"""MeshScope routes: registered asset IDs only, authenticated calls to MVS."""
import json
import math
import os
import re
import subprocess
import threading
import time
from pathlib import Path

import requests
from flask import jsonify, request, Response, stream_with_context


def register_mesmesh(app, app_dir, scan_sources, groups, assets, load_config):
    config_path=Path(os.environ.get("MESMESH_BRIDGE_CONFIG",str(Path.home()/".config/mesmesh/bridge.json")))
    if not config_path.exists(): config_path=Path(app_dir)/"mesmesh_backend.json"
    config=json.loads(config_path.read_text()) if config_path.exists() else {}
    url=config.get("url","").rstrip("/")
    headers={"Authorization":"Bearer "+config.get("token","")}
    write_lock=threading.Lock()
    address_cache={"url":url,"time":0.}

    def service_url():
        if config.get("container") and time.monotonic()-address_cache["time"]>30:
            address=subprocess.check_output(["docker","inspect","--format","{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}",config["container"]],text=True,timeout=8).split()[0]
            if not re.fullmatch(r"[0-9.]+",address): raise ValueError("Invalid MVS container address")
            address_cache.update(url=f"http://{address}:{int(config.get('port',8876))}",time=time.monotonic())
        return address_cache["url"]

    def call(path,payload=None,timeout=180,stream=False):
        base=service_url()
        if not base: raise ValueError("mesmesh calibration service is not configured")
        response=requests.request("POST" if payload is not None else "GET",base+path,json=payload,headers=headers,timeout=(8,timeout),stream=stream)
        if not response.ok:
            try: message=response.json().get("error",response.reason)
            except ValueError: message=response.reason
            response.close()
            raise ValueError(message)
        return response

    def context(group_id,data):
        scan_sources()
        group=groups().get(group_id)
        if not group: raise ValueError("Frame group not found")
        candidates=[a for a in group["assets"] if a["kind"]=="raw"]
        raw=next((a for a in candidates if a["id"]==data.get("rawAssetId")),None)
        raw=raw or (next((a for a in candidates if a.get("isDefault")),None) if not data.get("rawAssetId") else None)
        if not raw: raise ValueError("Please select a raw reconstruction mesh from the current group")
        payload=dict(framePath=group["path"],rawMeshPath=raw["path"],squareSizeCm=data.get("squareSizeCm",1.),options=data.get("options",{}))
        if data.get("assetId"):
            mesh=next((a for a in group["assets"] if a["id"]==data["assetId"] and a["kind"] in ("raw","post")),None)
            if not mesh: raise ValueError("Measurements can only be taken on a raw or segmented mesh in the current group")
            payload["meshPath"]=mesh["path"]
        return payload

    @app.errorhandler(requests.RequestException)
    def connection_error(error):
        return jsonify(error="Cannot connect to MVS calibration service; please check the mesmesh-worker service"),503

    def handled(fn):
        from functools import wraps
        @wraps(fn)
        def wrapped(*args,**kwargs):
            try: return fn(*args,**kwargs)
            except (ValueError,TypeError,KeyError) as exc: return jsonify(error=str(exc)),422
        return wrapped

    @app.get("/api/mesmesh/health")
    @handled
    def mm_health():
        return jsonify(call("/health",timeout=10).json())

    @app.post("/api/groups/<group_id>/mesmesh/state")
    @handled
    def mm_state(group_id):
        return jsonify(call("/state",context(group_id,request.get_json() or {})).json())

    @app.post("/api/groups/<group_id>/mesmesh/calibrate")
    @handled
    def mm_calibrate(group_id):
        data=request.get_json() or {}
        payload=context(group_id,data)
        payload["force"]=bool(data.get("force",False))
        response=call("/calibrate",payload)
        return jsonify(response.json()),response.status_code

    @app.get("/api/mesmesh/jobs/<job_id>")
    @handled
    def mm_job(job_id):
        if not re.fullmatch(r"[a-f0-9]{32}",job_id): raise ValueError("Invalid job ID")
        return jsonify(call("/jobs/"+job_id).json())

    @app.get("/api/mesmesh/evidence/<signature>/<job_id>/<filename>")
    @handled
    def mm_evidence(signature,job_id,filename):
        if not re.fullmatch(r"[a-f0-9]{24}",signature) or not re.fullmatch(r"[a-f0-9]{32}",job_id) or not re.fullmatch(r"view_\d{3}\.jpg|calibration\.json|diagnostics\.json",filename):
            raise ValueError("Invalid evidence path")
        response=call(f"/evidence/{signature}/{job_id}/{filename}",stream=True)
        def generate():
            try: yield from response.iter_content(1024*256)
            finally: response.close()
        return Response(stream_with_context(generate()),content_type=response.headers.get("Content-Type"),headers={"Cache-Control":"private, max-age=3600"})

    @app.post("/api/groups/<group_id>/mesmesh/pick")
    @handled
    def mm_pick(group_id):
        data=request.get_json() or {}
        payload=context(group_id,data)
        payload.update(origin=data.get("origin"),direction=data.get("direction"))
        return jsonify(call("/pick",payload).json())

    @app.post("/api/groups/<group_id>/mesmesh/preview")
    @handled
    def mm_preview(group_id):
        result=call("/preview",context(group_id,request.get_json() or {}),timeout=600).json()
        return jsonify(status="ready",progress=100,metadata=result["metadata"],modelUrl=f"/api/mesmesh/previews/{result['key']}.glb")

    @app.get("/api/mesmesh/previews/<key>.glb")
    @handled
    def mm_preview_file(key):
        if not re.fullmatch(r"[a-f0-9]{32}",key): raise ValueError("Invalid preview ID")
        response=call(f"/previews/{key}.glb",stream=True)
        def generate():
            try: yield from response.iter_content(1024*1024)
            finally: response.close()
        return Response(stream_with_context(generate()),content_type="model/gltf-binary",headers={"Cache-Control":"private, max-age=3600"})

    @app.post("/api/groups/<group_id>/mesmesh/dimensions")
    @handled
    def mm_dimensions(group_id):
        return jsonify(call("/dimensions",context(group_id,request.get_json() or {})).json())

    @app.route("/api/groups/<group_id>/mesmesh/export",methods=["GET","POST"])
    @handled
    def mm_export(group_id):
        data=request.get_json() or {} if request.method=="POST" else dict(request.args)
        if isinstance(data.get("options"),str): data["options"]=json.loads(data["options"])
        response=call("/export",context(group_id,data),timeout=600,stream=True)
        def generate():
            try: yield from response.iter_content(1024*1024)
            finally: response.close()
        return Response(stream_with_context(generate()),content_type="application/octet-stream",headers={"Content-Disposition":response.headers.get("Content-Disposition","attachment; filename=mesh_scaled_cm.ply"),"Cache-Control":"no-store"})

    @app.route("/api/groups/<group_id>/mesmesh/measurements",methods=["GET","PUT"])
    @handled
    def mm_measurements(group_id):
        scan_sources()
        if group_id not in groups(): raise ValueError("Frame group not found")
        folder=Path(load_config()["cache_dir"])/"mesmesh-measurements"
        folder.mkdir(parents=True,exist_ok=True)
        path=folder/(group_id+".json")
        if request.method=="GET":
            return jsonify(json.loads(path.read_text()) if path.exists() else {"measurements":[]})
        data=request.get_json() or {}
        records=data.get("measurements",[])
        if not isinstance(records,list) or len(records)>500: raise ValueError("Too many measurement entries")
        for record in records:
            if record.get("type") not in ("distance","polyline","angle","bounds"): raise ValueError("Invalid measurement type")
            if record.get("type")!="bounds":
                points=record.get("points",[])
                if not 2<=len(points)<=1000 or any(len(p)!=3 or any(not isinstance(v,(int,float)) or not math.isfinite(v) for v in p) for p in points):
                    raise ValueError("Invalid measurement coordinates")
            else:
                bounds=record.get("bounds",[])
                if len(bounds)!=2 or any(len(p)!=3 or any(not isinstance(v,(int,float)) or not math.isfinite(v) for v in p) for p in bounds):
                    raise ValueError("Invalid bounding dimension coordinates")
        encoded=json.dumps(data,ensure_ascii=False,allow_nan=False)
        if len(encoded)>2_000_000: raise ValueError("Measurement payload is too large")
        with write_lock:
            temporary=path.with_suffix(".tmp")
            temporary.write_text(encoded)
            temporary.replace(path)
        return jsonify(saved=True)
