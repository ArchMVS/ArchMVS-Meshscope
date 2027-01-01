"""Authenticated, read-only novel-view data. No fallback to GT metrics or stale revisions."""
from pathlib import Path
from flask import request,send_file,jsonify,abort,Response
from functools import lru_cache
from collections import defaultdict
from statistics import mean
import sqlite3,csv,io,json,os,time,zipfile,re,hashlib
ROOT=Path('/data2/cuihz/meshviz-reruns/nvs_v1')
PROTOCOL='nvs_v1_rays'
KEYS=('psnr_fg','ssim_fg','lpips_fg_alex','clip_image_cosine','psnr_inter','ssim_inter','coverage')
def read(p):return json.loads(p.read_text(encoding='utf8'))
def stamp(p):
    try:
        s=Path(p).stat()
        return [s.st_size,s.st_mtime_ns]
    except OSError:return None
@lru_cache(maxsize=64)
def case_file(p,modified):
    x=read(Path(p))
    if x['protocol']!=PROTOCOL:raise ValueError('different NVS protocol')
    return x
@lru_cache(maxsize=2560)
def gt(p,modified):
    try:
        if not modified or modified[0]>4194304:return {}
        t=read(p).get('texture',{})
        return {k:t.get(k) for k in ('psnr','ssim','lpips') if type(t.get(k)) in (int,float)}
    except (ValueError,OSError,AttributeError):return {}
def old(meta):
    p=Path(meta['path'])/'evaluation/metrics.json'
    st=stamp(p)
    return gt(p,tuple(st) if st else None)
def load():
    x=read(ROOT/'current.json')
    if x['protocol']!=PROTOCOL:raise ValueError('wrong protocol')
    return {k:case_file(d['path'],tuple(stamp(d['path']) or [])) for k,d in x['cases'].items()}
@lru_cache(maxsize=2)
def inventory(tag):
    return read(ROOT/'inventory.json'),{r['id']:r for r in read(ROOT/'snapshot.json')}
def valid(meta,row,data,heads,context=None):
    if row['status']!='ok':return row['status']
    gid=row['group'];h=heads.get(gid)
    if row['mode']=='shared':
        if (h['id'] if h else '')!=row['revision']:return 'revision_pending'
        if h and h['source_version']!=row['sourceVersion']:return 'stale'
    if context is not None:
        try:
            if context(gid).get('sourceVersion')!=row['sourceVersion']:return 'stale'
        except Exception:return 'source_pending'
    assets=data['assets']
    for a in (assets[gid+'_original'],assets[row['detail']]):
        if any(stamp(p)!=value for p,value in a['files'].items()):return 'stale'
    if row['version']!='original' and (not h or h['id']!=row['revision']):return 'stale'
    return 'ok'
@lru_cache(maxsize=160)
def timeline(ref):
    p=ROOT/'reference'/ref
    locked=read(p/'split.json')
    cand=read(p/'candidates.json')
    result={}
    for bin_no,(i,ranked) in enumerate(zip(locked['frames'],cand['ranked']),1):
        t=cand['pts_ms'][i]
        result[i]=dict(bin_no=bin_no,first_frame=ranked[0],selection_rank=ranked.index(i)+1,
            pts_ms=t,nearest_training_ms=min(abs(t-cand['pts_ms'][j]) for j in locked['excluded']))
    if len(result)!=20 or ref.split('_')[0]!=locked['id']:raise ValueError('split mismatch')
    return result

def rows(q,cases,heads,context=None):
    inv,snap=inventory(tuple(stamp(ROOT/'snapshot.json') or []))
    mode=q.get('mode','shared')
    if mode not in ('original','shared'):abort(400)
    try:
        progress=read(ROOT/'progress.json').get('cases',{})
    except (ValueError,OSError):
        progress={}
    for item in inv:
        c,pose,method,n=item['key'];ids=item['ids']
        dims=dict(case=c,pose=pose,method=method,count=n)
        if any(q.get(k) and q[k]!=str(v) for k,v in dims.items()):continue
        if q.get('group') and q['group'] not in ids:continue
        data=cases.get(c,{})
        matches=[i for i in ids if i in data.get('groups',{})]
        selected=[g for g in ids if snap[g]['color']]
        gid=matches[0] if len(matches)==1 else next(iter(selected or ids),'')
        if len(matches)==1:
            pack=data['groups'][gid];r=pack[mode].copy()
            state=valid(pack['meta'],r,data,heads,context)
            r.update(status=state,gt=old(pack['meta']),batch=data['batch'])
            if state!='ok':r.update(metrics={},detail=None)
            else:
                a=data['assets'][r['detail']]
                r['replaced']=sum(t['selection_rank']>1 for t in timeline(a['ref']).values())
        else:
            state=item['status']
            if state=='colored':state='source_pending' if len(selected)>1 else 'pending'
            if state=='pending':
                case_state=progress.get(c,{})
                state=case_state.get('excluded',{}).get(gid,case_state.get('status','pending'))
                if state=='published':state='coordinate_pending'
            r=dict(**dims,group=gid,status=state,registered=0,initial=None,metrics={},mode=mode,version='',revision='',protocol=PROTOCOL,detail=None,gt={})
        if q.get('group') and q['group']!=gid:continue
        if q.get('status') and q['status']!=r['status']:continue
        if q.get('origin')=='corrected' and not r.get('revision'):continue
        if q.get('origin')=='original' and r['version']!='original':continue
        yield r
def stats(entries,metric,axis,paired=False):
    if axis not in ('pose','method','count') or metric not in KEYS:abort(400)
    dims=['pose','method','count'];dims.remove(axis)
    cells=defaultdict(dict);labels=set()
    for r in entries:
        if paired:labels.add(str(r[axis]))
        m=r['metrics'].get(metric,{})
        value=float('inf') if m.get('perfect') else m.get('value')
        if value is None or r['status']!='ok':continue
        k=(r['case'],r['split'],*(r[d] for d in dims))
        cells[k][str(r[axis])]=value
    by=defaultdict(lambda:defaultdict(list))
    for key,values in cells.items():
        if paired and set(values)!=labels:continue
        for a,x in values.items():by[a][key[0]].append(x)
    result=[]
    for k,v in sorted(by.items(),key=lambda x:int(x[0]) if axis=='count' else x[0]):
        perfect=any(float('inf') in g for g in v.values())
        val=None if perfect else mean(mean(g) for g in v.values())
        result.append(dict(label=k,value=val,perfect=perfect,cases=len(v),groups=sum(map(len,v.values()))))
    return result
def csvfile(entries,cases,views):
    out=io.StringIO();writer=csv.writer(out);out.write('\ufeff')
    base=['group','case','pose','method','count','mode','version','revision','deleted','sourceVersion','protocol','split','mask','camera','status','registered','initial','replaced','coordinate','texture','batch','scale','lpips_model','clip_model','preprocessing']
    obs=['frame','bin_no','first_frame','selection_rank','pts_ms','nearest_training_ms','n_real','n_inter','mse','perfect_fg','perfect_inter','perception',*KEYS]+[f'{b}_{k}' for b in ('black','white') for k in ('mse','psnr','perfect','ssim','lpips_fg_alex','clip_image_cosine')]+['loc_inliers','loc_median','loc_p90','loc_positive','loc_cells','loc_nearestStep','loc_angle','intrinsics','pose_qt','reference_sha']
    bg=[b+'_'+k for b in ('black','white') for k in ('mse','psnr','ssim','lpips_fg_alex','clip_image_cosine')]
    writer.writerow(base+(obs if views else [f'{k}{suffix}' for k in KEYS for suffix in ('','_n','_status')]+bg+['gt_psnr','gt_ssim','gt_lpips']))
    for r in entries:
        a=cases[r['case']]['assets'][r['detail']] if r.get('detail') else {}
        mm=a.get('models',{})
        attrs={**r,'scale':a.get('scale'),'lpips_model':mm.get('lpips_v01'),'clip_model':mm.get('clip_sha'),'preprocessing':mm.get('preprocess')}
        header=[attrs.get(k) for k in base]
        if views:
            for v in a.get('views',[]):
                item={**v,**timeline(a['ref'])[v['frame']]}
                writer.writerow(header+[item.get(k) for k in obs])
        else:
            def background(k):
                items=a.get('views',[])
                if not items:return None
                if k.endswith('_psnr') and any(v.get(k[:-4]+'perfect') for v in items):return 'inf'
                return mean(v[k] for v in items)
            writer.writerow(header+[r['metrics'].get(k,{}).get(v) for k in KEYS for v in ('value','n','status')]+[background(k) for k in bg]+[r['gt'].get(k) for k in ['psnr','ssim','lpips']])
    return out.getvalue()
def register(app,shared,corrections):
    def select():
        cases=load();heads=shared.correction_heads()
        return cases,list(rows(request.args,cases,heads,corrections.context))
    @app.get('/api/nvs')
    def listing():
        cases,entries=select()
        metric=request.args.get('metric','psnr_fg')
        axis=request.args.get('axis','method')
        return jsonify(protocol=PROTOCOL,entries=entries,keys=KEYS,stats=stats(entries,metric,axis,request.args.get('paired','1')=='1'),cases=sorted(cases))
    @app.get('/api/nvs/export/<level>.csv')
    def export(level):
        if level not in ['summary','views']:abort(404)
        cases,entries=select()
        return Response(csvfile(entries,cases,level=='views'),mimetype='text/csv',headers={'Content-Disposition':'attachment; filename="nvs_'+level+'.csv"'})
    def asset(gid):
        if not re.fullmatch('grp_[a-f0-9]{18}',gid):abort(404)
        mode=request.args.get('mode','shared')
        if mode not in ['original','shared']:abort(400)
        for data in load().values():
            if gid not in data['groups']:continue
            pack=data['groups'][gid];r=pack[mode]
            if valid(pack['meta'],r,data,shared.correction_heads(gid),corrections.context)!='ok':abort(409)
            a=data['assets'][r['detail']]
            if request.args.get('key') and request.args.get('key')!=a['key']:abort(409)
            return r,a
        abort(404)
    @app.get('/api/nvs/<gid>')
    def detail(gid):
        r,a=asset(gid)
        sequence=timeline(a['ref'])
        return jsonify(entry=r,views=[{**v,**sequence[v['frame']]} for v in a['views']],
                       **{k:a[k] for k in ('scale','models','projection','key')})
    @app.get('/api/nvs/<gid>/<int:frame>/<kind>')
    def photo(gid,frame,kind):
        r,a=asset(gid)
        if frame not in [v['frame'] for v in a['views']]:abort(404)
        if kind not in ['real.jpg','sam2.png','render.jpg','alpha.png','error.jpg']:abort(404)
        path=ROOT/'reference'/a['ref'] if kind in ['real.jpg','sam2.png'] else Path(a['path'])
        with zipfile.ZipFile(path/'previews.zip') as z:
            payload=z.read(str(frame)+'_'+kind)
        res=send_file(io.BytesIO(payload),mimetype='image/jpeg' if kind.endswith('.jpg') else 'image/png')
        res.headers['Cache-Control']='private, no-store'
        return res
