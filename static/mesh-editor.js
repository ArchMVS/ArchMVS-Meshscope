import * as THREE from "three";
import { TransformControls } from "/static/vendor/TransformControls.js";
import { FragmentHighlight } from "/static/mesh-fragments.js?v=fragments-v2";
import { rectanglePlanes,insidePlanes,keptFaces,fragmentMask,withFragmentCut } from "/static/mesh-editor-math.js?v=fragments-v2";

import { backgroundEvaluationStatus } from "/static/evaluation-status.js?v=background-eval-v1";

const $ = (selector) => document.querySelector(selector);
const matrixRows = (matrix) => Array.from({length:4},(_,r) => Array.from({length:4},(_,c) => matrix.elements[c*4+r]));
const fromRows = (rows) => new THREE.Matrix4().set(...rows.flat());
const sameState=(a,b)=>Boolean(a&&b&&(a.cuts===b.cuts||JSON.stringify(a.cuts)===JSON.stringify(b.cuts))&&a.matrix.flat().every((v,i)=>Math.abs(v-b.matrix.flat()[i])<=1e-8*Math.max(1,Math.abs(v))));

export function correctionAsset(record) {
  const label=record.statistics.automaticAlignment?"Shared Auto-Alignment Result":"Shared Manual Correction";
  return { id:`manual_${record.id}`,correctionId:record.id,kind:"manual_pred",format:"ply",name:"corrected.ply",label,lossless:true,
    size:record.statistics.plyBytes,sizeLabel:`${(record.statistics.plyBytes/1024/1024).toFixed(1)} MB`,mtimeNs:record.id };
}

export class MeshEditor {
  constructor({api,createViewer,toast,onSaved,onNext}) {
    Object.assign(this,{api,createViewer,toast,onSaved,onNext});
    this.opened=false; this.viewer=null; this.generation=0; this.busy=false; this.records=[];
    this.dialog=$("#mesh-editor-dialog");
    this.fragments=new FragmentHighlight(text=>{
      $("#editor-fragments-status").textContent=text;
      this.renderFragmentButton();
    });
    $("#editor-highlight-fragments").addEventListener("change",()=>this.updateFragments());
    $("#editor-delete-fragments").addEventListener("click",()=>this.deleteFragments());
    $("#editor-close").addEventListener("click",()=>this.close());
    $("#editor-discard-close").addEventListener("click",()=>{this.dirty=false;this.close();});
    this.dialog.addEventListener("cancel",(event)=>{event.preventDefault();this.close();});
    for(const button of document.querySelectorAll("[data-editor-mode]")) button.addEventListener("click",()=>this.setMode(button.dataset.editorMode));
    $("#editor-delete").addEventListener("click",()=>this.deleteSelection());
    $("#editor-clear-selection").addEventListener("click",()=>this.clearSelection());
    $("#editor-undo").addEventListener("click",()=>this.undo());
    $("#editor-redo").addEventListener("click",()=>this.redo());
    $("#editor-reset").addEventListener("click",()=>{if(!this.ready||this.readOnly||this.busy)return;this.remember();this.restore({matrix:matrixRows(this.base),cuts:[]});});
    $("#editor-fit").addEventListener("click",()=>{if(this.viewer?.model)this.viewer.fitToObject();});
    $("#editor-save").addEventListener("click",()=>this.save());
    $("#editor-save-next").addEventListener("click",()=>this.save(true));
    $("#editor-evaluate").addEventListener("click",()=>this.evaluate());
    $("#editor-refine").addEventListener("click",()=>this.refine());
    $("#editor-alignment-strength").addEventListener("input",()=>this.renderAlignmentStrength());
    $("#editor-auto-align").addEventListener("click",()=>this.autoAlign());
    $("#editor-alignment-cancel").addEventListener("click",()=>this.cancelAlignment());
    $("#editor-alignment-candidate").addEventListener("change",()=>this.previewAlignment(Number($("#editor-alignment-candidate").value)));
    $("#editor-alignment-apply").addEventListener("click",()=>this.applyAlignment());
    $("#editor-alignment-discard").addEventListener("click",()=>this.discardAlignment());
    this.renderAlignmentStrength();
    $("#editor-show-gt").addEventListener("change",()=>{if(this.target)this.target.visible=$("#editor-show-gt").checked;});
    $("#editor-opacity").addEventListener("input",()=>this.styleTarget());
    $("#editor-apply-numbers").addEventListener("click",()=>this.applyNumbers());
    for(const name of ["tx","ty","tz","rx","ry","rz","scale"]) {
      $("#editor-"+name).addEventListener("change",()=>this.applyNumbers());
      $("#editor-"+name).addEventListener("keydown",event=>{if(event.key==="Enter"){event.preventDefault();this.applyNumbers();}});
    }
    document.addEventListener("keydown",(event)=>{
      if(!this.opened||this.busy||this.aligning||this.alignmentPreview||event.target.closest?.("input,select,textarea,[contenteditable=true]"))return;
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==="z"){event.preventDefault();event.shiftKey?this.redo():this.undo();return;}
      const key=event.key.toLowerCase();
      const modes={v:"browse",w:"translate",e:"rotate",r:"scale",b:"box"};
      if(modes[key]){event.preventDefault();this.setMode(modes[key]);}
      if(key==="delete"||key==="backspace"){event.preventDefault();this.deleteSelection();}
    });
  }

  message(text,error=false){$("#editor-status").textContent=text;$("#editor-status").classList.toggle("error",error);}

  async open(group,{userId=null,correctionId=null,highlightFragments=false}={}) {
    if(this.opened)return;
    this.opened=true;this.group=group;this.ready=false;this.dirty=false;this.busy=true;this.evaluating=false;clearTimeout(this.metricsPoll);
    this.history=[];this.future=[];this.cuts=[];this.savedRecord=null;this.records=[];
    this.aligning=false;this.alignmentPreview=null;this.alignmentJobId=null;this.alignmentGeneration=(this.alignmentGeneration||0)+1;
    const generation=++this.generation;
    if(highlightFragments)$("#editor-highlight-fragments").checked=true;
    this.updateFragments();
    $("#editor-discard-close").classList.add("hidden");
    $("#editor-identity").textContent=`${group.case} / ${group.poseSource} / ${group.method} / ${group.sourceGroup} / ${group.frameLabel}`;
    this.dialog.showModal();this.message("Loading full mesh and correction records...");this.render();
    if(highlightFragments)$("#editor-delete-fragments").scrollIntoView({block:"nearest"});
    if(!this.viewer)this.create();
    this.viewer.renderer.setAnimationLoop(()=>this.viewer.renderer.render(this.viewer.scene,this.viewer.camera));
    requestAnimationFrame(()=>this.viewer.resize());
    try {
      const query=userId?`?userId=${encodeURIComponent(userId)}`:"";
      this.context=await this.api(`/api/groups/${encodeURIComponent(group.id)}/mesh-corrections${query}`);
      if(!this.isCurrent(generation))return;
      if(!this.context.available)throw new Error(this.context.reason);
      this.readOnly=Boolean(this.context.readOnly);
      let record=this.context.latest;
      if(correctionId)record=await this.api(`/api/mesh-corrections/${encodeURIComponent(correctionId)}`);
      if(record&&(record.groupId!==group.id||(!this.context.shared&&record.userId!==this.context.userId)))throw new Error("Correction version does not match current experiment or user");
      this.expectedRevision=this.context.latest?.id||null;
      const viewingSaved=this.readOnly&&record;
      await this.viewer.load(viewingSaved?correctionAsset(record):this.context.prediction,group,[this.context.groundTruth]);
      if(!this.isCurrent(generation))return;
      if(!this.viewer.model||this.viewer.layers?.length!==2)throw new Error("Failed to load meshes. Please close and try again");
      this.prediction=this.viewer.layers[0];this.target=this.viewer.layers[1];
      this.target.visible=true;$("#editor-show-gt").checked=true;this.styleTarget();
      if(viewingSaved){this.savedRecord=record;this.pivot=null;this.cuts=record.cuts;this.readOnly=true;for(const key of ["tx","ty","tz","rx","ry","rz","scale"])$("#editor-"+key).value="";$("#editor-face-count").textContent=`Corrected: ${record.statistics.faces.toLocaleString()} faces · Deleted ${record.statistics.deletedFaces.toLocaleString()} faces`;}
      else {
        const sourceBox=new THREE.Box3().setFromObject(this.prediction),targetBox=new THREE.Box3().setFromObject(this.target);
        this.base=this.context.initialMatrix?fromRows(this.context.initialMatrix):this.boxAlignment(sourceBox,targetBox);
        this.pivotOrigin=sourceBox.getCenter(new THREE.Vector3()).applyMatrix4(this.base);
        this.prediction.removeFromParent();this.pivot=new THREE.Group();this.viewer.model.add(this.pivot);this.pivot.add(this.prediction);
        this.prediction.matrixAutoUpdate=false;
        this.prediction.matrix.copy(new THREE.Matrix4().makeTranslation(...this.pivotOrigin.clone().negate().toArray()).multiply(this.base));
        this.pivot.position.copy(this.pivotOrigin);this.pivot.updateMatrixWorld(true);
        this.prepareRecords();
        const reusable=record&&!record.stale&&record.sourceVersion===this.context.sourceVersion;
        const draft=reusable?{matrix:record.matrix,cuts:record.cuts}:{matrix:matrixRows(this.base),cuts:[]};
        this.restore(draft,false);this.savedRecord=reusable?record:null;this.savedState=draft;
        this.control.attach(this.pivot);
      }
      this.ready=true;this.busy=false;this.setMode("browse");this.viewer.fitToObject();
      this.updateFragments();
      this.message(this.readOnly?(record.sourceVersion!==this.context.sourceVersion?"Read-only view of older correction: source files have been updated, so current GT may differ from when it was saved.":"Admin read-only view: GT is fixed; rotate the view or download this correction."):this.context.latest?.stale?"Source files were updated; starting from the current original mesh while keeping the older correction.":this.savedRecord?"Loaded saved correction; you can continue editing.":!this.context.initialMatrix?"No valid auto-alignment found; applied rough bounding-box alignment. Adjust manually. GT is fixed; box selection passes through front and back faces.":"GT is fixed. Only the red Seg mesh is editable; box selection passes through front and back faces - confirm the blue highlight before deleting.");
      this.renderMetrics(this.savedRecord?.metrics);this.updateNumbers();this.render();this.watchEvaluation();
    } catch(error){if(this.isCurrent(generation)){this.busy=false;this.message(error.message,true);this.render();}}
  }

  create(){
    this.viewer=this.createViewer("editor",0xff636c);this.viewer.showPoses=false;this.viewer.separateLayers=true;this.viewer.layerColors=[0xff636c,0x51dc94];
    this.control=new TransformControls(this.viewer.camera,this.viewer.renderer.domElement);this.control.setSpace("world");
    this.viewer.scene.add(this.control.getHelper());
    this.control.addEventListener("dragging-changed",(event)=>{this.viewer.controls.enabled=!event.value&&this.mode!=="box";});
    this.control.addEventListener("mouseDown",()=>{this.dragStart=this.snapshot();});
    this.control.addEventListener("objectChange",()=>{
      if(!this.pivot)return;
      if(this.mode==="scale"){
        const axis=this.control.axis||"XYZ";
        const value=axis==="Y"?this.pivot.scale.y:axis==="Z"?this.pivot.scale.z:this.pivot.scale.x;
        this.pivot.scale.setScalar(THREE.MathUtils.clamp(value,.01,100));
      }
      this.pivot.updateMatrixWorld(true);this.dirty=true;this.renderMetrics(null);this.updateNumbers();this.render();
    });
    this.control.addEventListener("mouseUp",()=>{
      if(this.dragStart&&JSON.stringify(this.dragStart)!==JSON.stringify(this.snapshot()))this.remember(this.dragStart);
      this.dragStart=null;
    });
    const canvas=this.viewer.renderer.domElement;
    canvas.addEventListener("pointerdown",(event)=>{
      if(this.mode!=="box"||!this.ready||this.busy||this.readOnly||event.button!==0)return;
      event.preventDefault();event.stopImmediatePropagation();
      this.boxStart={x:event.clientX,y:event.clientY};canvas.setPointerCapture(event.pointerId);this.drawBox(event.clientX,event.clientY);
    },true);
    canvas.addEventListener("pointermove",(event)=>{if(this.boxStart){event.preventDefault();event.stopImmediatePropagation();this.drawBox(event.clientX,event.clientY);}},true);
    canvas.addEventListener("pointerup",(event)=>{
      if(!this.boxStart)return;event.preventDefault();event.stopImmediatePropagation();
      const start=this.boxStart;this.boxStart=null;$("#editor-selection-box").classList.add("hidden");
      if(canvas.hasPointerCapture(event.pointerId))canvas.releasePointerCapture(event.pointerId);
      this.selectRectangle(start,{x:event.clientX,y:event.clientY});
    },true);
    canvas.addEventListener("pointercancel",()=>{this.boxStart=null;$("#editor-selection-box").classList.add("hidden");});
  }

  boxAlignment(source,target){
    const scale=target.getSize(new THREE.Vector3()).length()/Math.max(source.getSize(new THREE.Vector3()).length(),1e-12);
    return new THREE.Matrix4().makeTranslation(...target.getCenter(new THREE.Vector3()).toArray()).multiply(new THREE.Matrix4().makeScale(scale,scale,scale)).multiply(new THREE.Matrix4().makeTranslation(...source.getCenter(new THREE.Vector3()).negate().toArray()));
  }

  prepareRecords(){
    this.records=[];this.viewer.model.updateMatrixWorld(true);
    const inverse=this.prediction.matrixWorld.clone().invert();
    this.prediction.traverse((mesh)=>{
      if(!mesh.isMesh)return;
      const geometry=mesh.geometry,position=geometry.getAttribute("position");
      const index=geometry.index?new Uint32Array(geometry.index.array):Uint32Array.from({length:position.count},(_,i)=>i);
      const centers=new Float64Array(index.length);const local=inverse.clone().multiply(mesh.matrixWorld),point=new THREE.Vector3();
      for(let face=0;face<index.length/3;face++){
        point.set(0,0,0);
        for(let j=0;j<3;j++){const k=index[face*3+j];point.x+=position.getX(k)/3;point.y+=position.getY(k)/3;point.z+=position.getZ(k)/3;}
        point.applyMatrix4(local);centers.set(point.toArray(),face*3);
      }
      this.records.push({mesh,index,centers,keep:new Uint8Array(index.length/3).fill(1),highlight:null});
    });
  }

  currentMatrix(){this.pivot.updateMatrixWorld(true);return this.pivot.matrix.clone().multiply(this.prediction.matrix);}
  // Cuts are replaced, never mutated. Pose history can share large face masks.
  snapshot(){return {matrix:matrixRows(this.currentMatrix()),cuts:this.cuts};}
  remember(state=this.snapshot()){this.history.push(state);if(this.history.length>50)this.history.shift();this.future=[];this.render();}

  restore(state,mark=true){
    this.clearSelection();this.cuts=state.cuts;
    const pivotMatrix=fromRows(state.matrix).multiply(this.base.clone().invert()).multiply(new THREE.Matrix4().makeTranslation(...this.pivotOrigin.toArray()));
    pivotMatrix.decompose(this.pivot.position,this.pivot.quaternion,this.pivot.scale);this.pivot.updateMatrixWorld(true);
    this.applyCuts();this.updateNumbers();if(mark){this.dirty=!sameState(state,this.savedState);this.renderMetrics(this.dirty?null:this.savedRecord?.metrics);}this.render();
  }

  applyCuts(){
    this.fragments.clear();
    const total=this.records.reduce((sum,r)=>sum+r.index.length/3,0);
    const mask=fragmentMask(this.cuts,total),boxes=this.cuts.filter(c=>c.kind!=="fragments");
    let firstFace=0;
    for(const record of this.records){
      const keep=keptFaces(record.centers,boxes,mask,firstFace);record.keep=keep;
      firstFace+=keep.length;
      const count=keep.reduce((sum,value)=>sum+value,0),index=new Uint32Array(count*3);let offset=0;
      const position=record.mesh.geometry.getAttribute("position"),bounds=new THREE.Box3(),point=new THREE.Vector3();
      for(let face=0;face<keep.length;face++)if(keep[face])for(let j=0;j<3;j++){
        const k=record.index[face*3+j];index[offset++]=k;point.fromBufferAttribute(position,k);bounds.expandByPoint(point);
      }
      const geometry=record.mesh.geometry;geometry.dispose();geometry.setIndex(new THREE.BufferAttribute(index,1));geometry.boundingBox=bounds;geometry.boundingSphere=bounds.getBoundingSphere(new THREE.Sphere());
    }
    const remaining=this.records.reduce((sum,r)=>sum+r.mesh.geometry.index.count/3,0);
    $("#editor-face-count").textContent=`Remaining ${remaining.toLocaleString()} faces · Deleted ${(total-remaining).toLocaleString()} faces`;
    if(this.ready)this.updateFragments();
  }

  updateFragments(){this.fragments.show(this.ready?this.prediction:null,$("#editor-highlight-fragments").checked);}

  canEdit(){return this.ready&&!this.busy&&!this.readOnly&&!this.aligning&&!this.alignmentPreview;}

  highlightedFragments(){
    const selection=this.fragments.selection;
    if(!this.canEdit()||!$("#editor-highlight-fragments").checked||!selection||selection.target!==this.prediction)return null;
    return selection.faceIds.length>0&&selection.faceIds.length<selection.visibleCount?selection:null;
  }

  renderFragmentButton(){
    const selection=this.highlightedFragments(),button=$("#editor-delete-fragments");
    button.disabled=!selection;
    button.textContent=selection?`Delete all highlighted fragments (${selection.faceIds.length.toLocaleString()} faces)`:"Delete all highlighted fragments";
  }

  deleteFragments(){
    const selection=this.highlightedFragments();
    if(!selection)return;
    let cuts;
    try { cuts=withFragmentCut(this.records,this.cuts,selection); }
    catch(error){this.updateFragments();this.message(error.message,true);return;}
    this.commitDeletion(cuts);
    this.message(`Deleted ${selection.faceIds.length.toLocaleString()} yellow-highlighted faces. Undoable; takes effect after saving.`);
  }

  setMode(mode){
    if((!this.ready||this.readOnly||this.busy||this.aligning||this.alignmentPreview)&&mode!=="browse")return;
    this.mode=mode;
    for(const b of document.querySelectorAll("[data-editor-mode]"))b.classList.toggle("active",b.dataset.editorMode===mode);
    if(this.control){this.control.enabled=!["browse","box"].includes(mode)&&!this.readOnly;this.control.getHelper().visible=this.control.enabled;if(this.control.enabled)this.control.setMode(mode);}
    if(this.viewer)this.viewer.controls.enabled=mode!=="box"&&!this.busy;
  }

  drawBox(x,y){const rect=this.viewer.renderer.domElement.getBoundingClientRect(),box=$("#editor-selection-box");box.classList.remove("hidden");Object.assign(box.style,{left:`${Math.min(x,this.boxStart.x)-rect.left}px`,top:`${Math.min(y,this.boxStart.y)-rect.top}px`,width:`${Math.abs(x-this.boxStart.x)}px`,height:`${Math.abs(y-this.boxStart.y)}px`});}

  selectRectangle(start,end){
    this.clearSelection();if(Math.abs(start.x-end.x)<4||Math.abs(start.y-end.y)<4)return;
    const rect=this.viewer.renderer.domElement.getBoundingClientRect();
    const x=(v)=>(v-rect.left)/rect.width*2-1,y=(v)=>1-(v-rect.top)/rect.height*2;
    this.viewer.camera.updateMatrixWorld(true);
    const clip=this.viewer.camera.projectionMatrix.clone().multiply(this.viewer.camera.matrixWorldInverse).multiply(this.currentMatrix());
    const planes=rectanglePlanes(matrixRows(clip).flat(),{minX:Math.min(x(start.x),x(end.x)),maxX:Math.max(x(start.x),x(end.x)),minY:Math.min(y(start.y),y(end.y)),maxY:Math.max(y(start.y),y(end.y))});
    let total=0;
    for(const record of this.records){
      const selected=[];
      for(let i=0;i<record.keep.length;i++)if(record.keep[i]&&insidePlanes(record.centers[i*3],record.centers[i*3+1],record.centers[i*3+2],planes)){selected.push(record.index[i*3],record.index[i*3+1],record.index[i*3+2]);total++;}
      if(selected.length){const geometry=new THREE.BufferGeometry();geometry.setAttribute("position",record.mesh.geometry.getAttribute("position"));geometry.setIndex(selected);
        const highlight=new THREE.Mesh(geometry,new THREE.MeshBasicMaterial({color:0x6ba8ff,transparent:true,opacity:.65,depthTest:false,depthWrite:false,side:THREE.DoubleSide}));highlight.userData.editorSelection=true;highlight.renderOrder=5;highlight.raycast=()=>{};record.mesh.add(highlight);record.highlight=highlight;}
    }
    this.selection=total?{planes,count:total}:null;$("#editor-selection-count").textContent=total?`Selected ${total.toLocaleString()} faces in blue (incl. back faces); confirm to delete` : "No deletable faces in selection";this.render();
  }

  clearSelection(){
    for(const record of this.records)if(record.highlight){record.highlight.removeFromParent();record.highlight.geometry.dispose();record.highlight.material.dispose();record.highlight=null;}
    this.selection=null;$("#editor-selection-count").textContent="Box selection passes through the mesh; confirm the blue highlight before deleting.";this.render();
  }

  deleteSelection(){
    if(!this.selection||!this.canEdit())return;
    const remaining=this.records.reduce((sum,r)=>sum+r.mesh.geometry.index.count/3,0);
    if(this.selection.count>=remaining){this.message("Cannot delete the entire mesh. Narrow your selection.",true);return;}
    if(this.cuts.filter(c=>c.planes).length>=64){this.message("Reached the limit of 64 box selections.",true);return;}
    this.commitDeletion([...this.cuts,{planes:this.selection.planes}]);
  }

  commitDeletion(cuts){
    this.remember();this.cuts=cuts;this.clearSelection();this.applyCuts();this.dirty=true;this.renderMetrics(null);this.render();
  }

  undo(){if(!this.canEdit()||!this.history.length)return;this.future.push(this.snapshot());this.restore(this.history.pop());this.message("Undid last action.");}
  redo(){if(!this.canEdit()||!this.future.length)return;this.history.push(this.snapshot());this.restore(this.future.pop());this.message("Redid last action.");}

  updateNumbers(){
    if(!this.pivot)return;
    const translation=this.pivot.position.clone().sub(this.pivotOrigin),rotation=new THREE.Euler().setFromQuaternion(this.pivot.quaternion,"XYZ");
    for(const [name,value] of Object.entries({tx:translation.x,ty:translation.y,tz:translation.z,rx:THREE.MathUtils.radToDeg(rotation.x),ry:THREE.MathUtils.radToDeg(rotation.y),rz:THREE.MathUtils.radToDeg(rotation.z),scale:this.pivot.scale.x}))$("#editor-"+name).value=Math.abs(value)<1e-9?0:Number(value.toPrecision(8));
  }

  applyNumbers(){
    if(!this.ready||this.busy||this.readOnly)return;
    const values=Object.fromEntries(["tx","ty","tz","rx","ry","rz","scale"].map((key)=>[key,Number($("#editor-"+key).value)]));
    if(Object.values(values).some((value)=>!Number.isFinite(value))||values.scale<.01||values.scale>100){this.message("Enter valid numbers; uniform scale range is 0.01-100.",true);this.updateNumbers();return;}
    const before=this.snapshot();this.pivot.position.copy(this.pivotOrigin).add(new THREE.Vector3(values.tx,values.ty,values.tz));
    this.pivot.quaternion.setFromEuler(new THREE.Euler(...[values.rx,values.ry,values.rz].map(THREE.MathUtils.degToRad),"XYZ"));this.pivot.scale.setScalar(values.scale);this.pivot.updateMatrixWorld(true);
    if(this.snapshot().matrix.flat().some((v,i)=>Math.abs(v-before.matrix.flat()[i])>1e-9)){this.remember(before);this.dirty=true;this.renderMetrics(null);}this.render();
  }

  styleTarget(){if(!this.target)return;const opacity=Number($("#editor-opacity").value);this.target.traverse((child)=>{if(child.material){child.material.transparent=opacity<1;child.material.opacity=opacity;child.material.depthWrite=opacity>=1;child.material.needsUpdate=true;}});}

  renderMetrics(metrics){
    const geo=metrics?.geometric;
    const format=v=>typeof v==="number"&&Number.isFinite(v)?Number(v.toPrecision(6)).toString():"-";
    const native=metrics?.configuration?.engine==="archmvs";
    $("#editor-metrics").textContent=geo?`CD-L2 ${format(geo.CD_L2)} · F-score ${format(geo["F-Score"])} · NC ${format(geo.NC)}\n`+(native?`PSNR ${format(metrics.texture?.psnr)} · LPIPS ${format(metrics.texture?.lpips)} · SSIM ${format(metrics.texture?.ssim)}\nNative ArchMVS Evaluation · F-threshold ${metrics.configuration.f_threshold} · Preserving manual pose${metrics.texture_error?"\nTexture evaluation unavailable: "+metrics.texture_error:""}`:"Previously saved quick geometry check; native evaluation runs in the background.") : "Evaluation will run in the background and appear when ready; you can proceed to the next item.";
  }

  render(){
    const editable=this.canEdit();
    this.renderFragmentButton();
    for(const b of document.querySelectorAll("[data-editor-mode]"))b.disabled=!editable&&b.dataset.editorMode!=="browse";
    for(const key of ["tx","ty","tz","rx","ry","rz","scale","apply-numbers"])$("#editor-"+key).disabled=!editable;
    $("#editor-save").disabled=!editable||Boolean(this.savedRecord&&!this.dirty);$("#editor-refine").disabled=!editable;$("#editor-reset").disabled=!editable;
    $("#editor-save-next").disabled=!editable;
    $("#editor-save-next").textContent=this.savedRecord&&!this.dirty?"Next":"Save & Next";
    const pending=["queued","working"].includes(this.savedRecord?.evaluationJob?.status);
    $("#editor-evaluate").disabled=!editable||!this.savedRecord||this.dirty||this.schedulingEvaluation||pending;
    $("#editor-evaluate").textContent=pending?"Background Evaluation Queued":this.savedRecord?.evaluationJob?.status==="error"?"Retry Background Evaluation":"Re-queue Background Evaluation";
    $("#editor-background-evaluation").textContent=backgroundEvaluationStatus(this.savedRecord);
    $("#editor-delete").disabled=!editable||!this.selection;$("#editor-clear-selection").disabled=!this.selection||this.busy;
    $("#editor-undo").disabled=!editable||!this.history?.length;$("#editor-redo").disabled=!editable||!this.future?.length;
    $("#editor-close").disabled=this.busy&&!this.evaluating;$("#editor-discard-close").disabled=this.busy;
    $("#editor-dirty").textContent=this.readOnly?"Read-only View":this.dirty?"Unsaved Changes":this.savedRecord?"Shared Correction Saved":"Editing Shared Correction";
    if(this.alignmentPreview)$("#editor-dirty").textContent="Auto-Alignment Preview · Not Applied";
    $("#editor-auto-align").disabled=!editable;
    $("#editor-alignment-strength").disabled=!editable;
    $("#editor-alignment-cancel").classList.toggle("hidden",!this.aligning);
    $("#editor-alignment-preview").classList.toggle("hidden",!this.alignmentPreview);
    const download=$("#editor-download");download.classList.toggle("hidden",!this.savedRecord);if(this.savedRecord)download.href=this.savedRecord.downloadUrl;else download.removeAttribute("href");
    for(const [selector,url] of [["#editor-original-download",this.savedRecord?.originalSegUrl],["#editor-evaluation-download",this.savedRecord?.evaluation?.downloadUrl]]){
      const link=$(selector);link.classList.toggle("hidden",!url);if(url)link.href=url;else link.removeAttribute("href");
    }
  }

  async evaluate(){
    if(!this.savedRecord||this.dirty||this.busy||this.readOnly||this.schedulingEvaluation)return;
    const generation=this.generation,revision=this.savedRecord.id;this.schedulingEvaluation=true;this.render();
    try{
      const job=await this.api(`/api/mesh-corrections/${revision}/evaluate`,{method:"POST",body:"{}"});
      if(!this.isCurrent(generation)||this.savedRecord.id!==revision)return;
      this.savedRecord.evaluationJob=job;
      this.message("Added to background evaluation queue; you can proceed to the next item.");this.watchEvaluation();
    }catch(error){if(this.isCurrent(generation))this.message(error.message,true);}
    finally{this.schedulingEvaluation=false;if(this.isCurrent(generation))this.render();}
  }

  watchEvaluation(){
    clearTimeout(this.metricsPoll);
    if(!this.opened||!this.savedRecord||!["queued","working"].includes(this.savedRecord.evaluationJob?.status))return;
    const generation=this.generation,revision=this.savedRecord.id;
    this.metricsPoll=setTimeout(async()=>{
      try{
        const updated=await this.api(`/api/mesh-corrections/${revision}`);
        if(!this.isCurrent(generation)||this.savedRecord?.id!==revision)return;
        this.savedRecord=updated;if(!this.dirty&&!this.alignmentPreview)this.renderMetrics(updated.metrics);this.render();this.watchEvaluation();
      }catch(error){if(this.isCurrent(generation)&&this.savedRecord?.id===revision){this.message("Unable to read background evaluation status right now; saved changes are preserved.",true);this.watchEvaluation();}}
    },2500);
  }

  async process(kind){
    if(!this.ready||this.busy||this.readOnly)return null;
    this.busy=true;this.setMode("browse");this.render();
    const generation=this.generation;
    try{
      const draft=this.snapshot();
      let job=await this.api(`/api/groups/${encodeURIComponent(this.group.id)}/mesh-corrections${kind==="refine"?"/refine":""}`,{method:"POST",body:JSON.stringify({...draft,sourceVersion:this.context.sourceVersion,expectedRevision:this.expectedRevision})});
      while(this.isCurrent(generation)&&!["done","error"].includes(job.status)){
        this.message(`${job.message} · ${job.progress}%`);await new Promise((resolve)=>setTimeout(resolve,700));
        job=await this.api(`/api/mesh-correction-jobs/${job.id}`);
      }
      if(!this.isCurrent(generation))return null;
      if(job.status==="error")throw new Error(job.message);
      return job.result;
    }catch(error){if(this.isCurrent(generation))this.message(error.message,true);return null;}
    finally{if(this.isCurrent(generation)){this.busy=false;this.setMode("browse");this.render();}}
  }

  async save(next=false){
    if(!this.ready||this.busy||this.readOnly)return;
    let record=this.savedRecord;
    if(this.dirty||!record){
      record=await this.process("save");if(!record)return;
      this.savedRecord=record;this.expectedRevision=record.id;this.savedState=this.snapshot();this.dirty=false;
      this.renderMetrics(record.metrics);this.message("Correction saved and queued for background evaluation; you can proceed to the next item.");this.render();this.watchEvaluation();
    }
    if(next){const group=this.group;this.close();this.toast("Correction saved; evaluation continues in the background");await this.onNext?.(record,group);}
    else await this.onSaved?.(record,this.group);
  }
  async refine(){if(!this.ready||this.busy||this.readOnly)return;const before=this.snapshot(),result=await this.process("refine");if(!result)return;this.remember(before);this.restore({matrix:result.matrix,cuts:this.cuts});this.message(`Local ICP refinement complete (undoable). Overlap: ${(result.fitness*100).toFixed(1)}%.`);}

  renderAlignmentStrength(){
    const value=Number($("#editor-alignment-strength").value);
    $("#editor-alignment-strength-value").textContent=value.toFixed(2);
    $("#editor-alignment-strength-help").textContent=value===0?"0: Existing local ICP - fine-tunes rotation and translation only, with fixed scale.":value===1?"1: Full MVS global alignment - allows large changes in orientation, position, and scale.":"Combines candidate search with multi-stage ICP; higher values allow larger adjustments.";
  }

  async autoAlign(){
    if(!this.ready||this.busy||this.readOnly||this.aligning||this.alignmentPreview)return;
    const generation=this.generation,request=++this.alignmentGeneration,before=this.snapshot(),beforeDirty=this.dirty;
    const strength=Number($("#editor-alignment-strength").value);
    this.aligning=true;this.setMode("browse");this.render();this.message("Submitting auto-alignment (cancellable); current edits are preserved.");
    const current=()=>this.isCurrent(generation)&&request===this.alignmentGeneration;
    try{
      let job=await this.api(`/api/groups/${encodeURIComponent(this.group.id)}/alignment-suggestions`,{method:"POST",body:JSON.stringify({...before,strength,sourceVersion:this.context.sourceVersion})});
      if(!current()){this.api(`/api/alignment-suggestion-jobs/${job.id}`,{method:"DELETE"}).catch(()=>{});return;}
      this.alignmentJobId=job.id;
      while(current()&&["queued","working"].includes(job.status)){
        this.message(`${job.message} · ${job.progress}%`);
        await new Promise(resolve=>setTimeout(resolve,800));if(!current())return;
        job=await this.api(`/api/alignment-suggestion-jobs/${job.id}`);
      }
      if(!current())return;
      if(job.status==="cancelled"){this.message("Auto-alignment cancelled; current edits preserved.");return;}
      if(job.status!=="done")throw new Error(job.message||"Auto-alignment did not finish; please retry");
      if(job.sourceVersion!==this.context.sourceVersion)throw new Error("Source mesh was updated; please reopen the editor");
      const candidates=job.result?.candidates||[];
      if(!candidates.length){this.message("No reliable improvement found; current pose kept. Try adjusting the strength factor.");return;}
      this.alignmentPreview={before,beforeDirty,candidates,strength,index:0};
      $("#editor-alignment-candidate").innerHTML=candidates.map((_,i)=>`<option value="${i}">Suggestion ${i+1}${i===0?" · Recommended":""}</option>`).join("");
      this.previewAlignment(0);
    }catch(error){if(current())this.message(error.message,true);}
    finally{if(current()){this.aligning=false;this.alignmentJobId=null;this.render();}}
  }

  cancelAlignment(){
    const id=this.alignmentJobId;this.alignmentGeneration++;this.alignmentJobId=null;this.aligning=false;
    if(id)this.api(`/api/alignment-suggestion-jobs/${id}`,{method:"DELETE"}).catch(error=>{if(this.opened)this.toast(error.message,"error");});
    this.message("Auto-alignment cancelled; current edits preserved.");this.render();
  }

  previewAlignment(index){
    const preview=this.alignmentPreview;if(!preview||!preview.candidates[index])return;
    preview.index=index;this.restore({matrix:preview.candidates[index].matrix,cuts:preview.before.cuts},false);
    this.renderMetrics(null);this.render();
    const d=preview.candidates[index].diagnostics||{},overlap=d.sourceOverlap??d.source_overlap??d.fitness;
    this.message(`Strength ${preview.strength.toFixed(2)} · Suggestion ${index+1}${typeof overlap==="number"?` · Overlap ${(overlap*100).toFixed(1)}%`:""}. Previewing - click "Apply Suggestion" to apply; save to write the correction.`);
  }

  applyAlignment(){
    const preview=this.alignmentPreview;if(!preview)return;
    const selected=preview.candidates[preview.index];this.alignmentPreview=null;
    this.remember(preview.before);this.restore({matrix:selected.matrix,cuts:preview.before.cuts});
    this.message("Auto-alignment applied (undoable); saving will automatically queue background evaluation.");
  }

  discardAlignment(){
    const preview=this.alignmentPreview;if(!preview)return;this.alignmentPreview=null;
    this.restore(preview.before,false);this.dirty=preview.beforeDirty;
    this.renderMetrics(this.dirty?null:this.savedRecord?.metrics);this.render();this.message("Suggestion discarded; restored edits from before auto-alignment.");
  }
  isCurrent(generation){return this.opened&&this.generation===generation;}

  close(){
    if(this.aligning)this.cancelAlignment();
    if(this.alignmentPreview)this.discardAlignment();
    if(this.busy&&!this.evaluating)return;
    if(this.dirty){this.message('You have unsaved changes. Please save first or click "Discard & Close".',true);$("#editor-discard-close").classList.remove("hidden");return;}
    clearTimeout(this.metricsPoll);this.opened=false;this.generation++;this.busy=false;this.evaluating=false;this.control?.detach();
    this.fragments.clear();
    if(this.viewer){this.viewer.loadToken++;this.viewer.clear();this.viewer.renderer.setAnimationLoop(null);}
    this.records=[];this.prediction=null;this.target=null;this.pivot=null;this.dialog.close();
  }
}
