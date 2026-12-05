import { assertHtmlPictureSpatialState } from "./picture-space.js";

/** Geometry is evaluated in signal coordinates, never inferred from DOM measurements. */
export const pictureSpaceRuntime = `
const assertSpatialState=${assertHtmlPictureSpatialState.toString()};
let pictureGeometry=new Map(),pictureSupport=new Map(),pictureGeometryFrame=-1;
const emptyPicture=()=>({x:0,y:0,width:0,height:0});
function unionPicture(rects){
  const values=rects.filter(r=>r.width>0&&r.height>0);
  if(!values.length)return emptyPicture();
  const x=Math.min(...values.map(r=>r.x)),y=Math.min(...values.map(r=>r.y));
  return {x,y,width:Math.max(...values.map(r=>r.x+r.width))-x,height:Math.max(...values.map(r=>r.y+r.height))-y};
}
function intersectPicture(a,b){
  const x=Math.max(a.x,b.x),y=Math.max(a.y,b.y);
  return {x,y,width:Math.max(0,Math.min(a.x+a.width,b.x+b.width)-x),height:Math.max(0,Math.min(a.y+a.height,b.y+b.height)-y)};
}
function clipNearPlane(points,eps){
  const out=[];
  for(let i=0;i<points.length;i++){
    const a=points[i],b=points[(i+1)%points.length];
    const inA=a.w>=eps,inB=b.w>=eps;
    if(inA&&inB)out.push(b);
    else if(inA&&!inB){const t=(eps-a.w)/(b.w-a.w);out.push({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t,w:eps});}
    else if(!inA&&inB){const t=(eps-a.w)/(b.w-a.w);out.push({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t,w:eps},b);}
  }
  return out;
}
function projectPicture(rect,m){
  if(rect.width<=0||rect.height<=0)return emptyPicture();
  const points=[[rect.x,rect.y],[rect.x+rect.width,rect.y],[rect.x+rect.width,rect.y+rect.height],[rect.x,rect.y+rect.height]]
    .map(([x,y])=>({x:m[0]*x+m[4]*y+m[12],y:m[1]*x+m[5]*y+m[13],w:m[3]*x+m[7]*y+m[15]}));
  const clipped=clipNearPlane(points,1e-4);
  if(clipped.length<3)return emptyPicture();
  const xs=clipped.map(p=>p.x/p.w),ys=clipped.map(p=>p.y/p.w),x=Math.min(...xs),y=Math.min(...ys);
  return {x,y,width:Math.max(...xs)-x,height:Math.max(...ys)-y};
}
function applySpatialState(record,value){
  assertSpatialState(value);
  record.state=value;
  const target=record.element;
  if(target){
    target.style.transform=value.transform?'matrix3d('+value.transform.join(',')+')':'';
    // Clip is in the untransformed reference frame.
    record.element.style.clipPath=value.clip==='reference'?'inset(0)':'';
  }
}
function refreshPictureGeometry(){
  const previous=pictureGeometry;
  pictureGeometry=new Map();pictureSupport=new Map();
  for(const element of document.querySelectorAll('[data-hypit-geometry]')){
    const geometry=JSON.parse(element.dataset.hypitGeometry),old=previous.get(element.id);
    const record={element,geometry,state:old?.element===element?old.state:undefined};
    pictureGeometry.set(element.id,record);
    if(geometry.kind==='effect'&&geometry.spatial!==undefined&&geometry.spatial!=='render')applySpatialState(record,geometry.spatial);
  }
}
function pictureBounds(id){
  if(pictureSupport.has(id))return pictureSupport.get(id);
  const record=pictureGeometry.get(id);
  if(!record)throw new Error('Missing Picture geometry '+id);
  const {element,geometry:g}=record;
  let rect;
  if(!inFrame(spans(element),pictureGeometryFrame))rect=emptyPicture();
  else if(element.dataset.hypitSnapshot){
    const snapshot=document.getElementById(element.dataset.hypitSnapshot);
    const mix=pictureGeometry.get(snapshot.parentElement.closest('canvas[data-hypit-drawable]').id);
    rect=pictureBounds(mix.geometry.inputs[0]);
  }
  else if(g.kind==='leaf')rect=g.reference;
  else if(g.kind==='crop')rect=intersectPicture(pictureBounds(g.input),g.rect);
  else if(g.kind==='map')rect=projectPicture(pictureBounds(g.input),g.matrix);
  else {
    const inputs=g.inputs.map(pictureBounds);
    rect=g.kind==='intersection'?inputs.reduce(intersectPicture):unionPicture(inputs);
    if(g.kind==='effect'){
      const value=record.state??{};
      if(g.spatial==='render'&&!record.state)throw new Error('Missing Picture spatial result '+id);
      if(value.includeReference)rect=unionPicture([rect,g.reference]);
      if(value.outset&&rect.width>0&&rect.height>0){const o=value.outset;rect={x:rect.x-o.left,y:rect.y-o.top,width:rect.width+o.left+o.right,height:rect.height+o.top+o.bottom};}
      if(value.clip==='reference')rect=intersectPicture(rect,g.reference);
      if(value.transform)rect=projectPicture(rect,value.transform);
    }
  }
  if(!Object.values(rect).every(Number.isFinite))throw new Error('Nonfinite Picture support '+id);
  pictureSupport.set(id,rect);return rect;
}
function pictureMagnification(rect,m){
  if(m[3]===0&&m[7]===0&&m[15]!==0){
    const a=m[0]/m[15],b=m[1]/m[15],c=m[4]/m[15],d=m[5]/m[15];
    const x=a*a+b*b,y=c*c+d*d,z=a*c+b*d;
    return Math.max(1,Math.sqrt((x+y+Math.hypot(x-y,2*z))/2));
  }
  const corners=[[rect.x,rect.y],[rect.x+rect.width,rect.y],[rect.x,rect.y+rect.height],[rect.x+rect.width,rect.y+rect.height]];
  const w=corners.map(([x,y])=>m[3]*x+m[7]*y+m[15]);
  if(w.every(v=>v<=0))return 1;
  const minimum=Math.min(...w);if(minimum<=0)return 1;
  // Conservative Jacobian bound over the finite input rectangle.
  const derivative=(a,b,c,p,q)=>Math.max(...corners.map(([x,y])=>Math.abs(a*(m[3]*x+m[7]*y+m[15])-(b*x+c*y+p)*q)))/(minimum*minimum);
  const dx=derivative(m[0],m[0],m[4],m[12],m[3]),dy=derivative(m[4],m[0],m[4],m[12],m[7]);
  const ex=derivative(m[1],m[1],m[5],m[13],m[3]),ey=derivative(m[5],m[1],m[5],m[13],m[7]);
  return Math.max(1,Math.sqrt(Math.max(dx*dx+ex*ex,dy*dy+ey*ey)+Math.abs(dx*dy+ex*ey)));
}
function preparePictureGeometry(frame,canvases){
  pictureGeometryFrame=frame;pictureSupport=new Map();
  for(const canvas of canvases){
    const record=pictureGeometry.get(canvas.id);if(!record)continue;
    let rect=pictureBounds(canvas.id),density=Number(canvas.dataset.hypitDensity)||1;
    for(let parent=canvas.parentElement;parent;parent=parent.parentElement){
      const ancestor=pictureGeometry.get(parent.id);
      if(ancestor?.geometry.kind==='effect'&&ancestor.state?.transform){
        const input=unionPicture(ancestor.geometry.inputs.map(pictureBounds));
        density*=pictureMagnification(input,ancestor.state.transform);
      }
    }
    if(rect.width<=0||rect.height<=0){
      canvas.hypitRasterRegion=emptyPicture();
      canvas.style.left='0px';canvas.style.top='0px';canvas.style.width='0px';canvas.style.height='0px';
      if(canvas.dataset.hypitDrawable==='alpha-mix'){
        const snapshot=canvas.children[0].querySelector('canvas[data-hypit-drawable="snapshot"]');
        snapshot.hypitRasterRegion=emptyPicture();
        snapshot.style.cssText='position:absolute;left:0px;top:0px;width:0px;height:0px';
      }
      continue;
    }
    const x=Math.floor(rect.x*density)/density,y=Math.floor(rect.y*density)/density;
    const width=Math.max(1,Math.ceil((rect.x+rect.width-x)*density)),height=Math.max(1,Math.ceil((rect.y+rect.height-y)*density));
    if(width>16384||height>16384||width*height>67108864)throw new Error('Picture raster exceeds the local renderer capacity. Reduce effect extent or output scale.');
    const size={x,y,width:width/density,height:height/density};
    canvas.hypitRasterRegion=size;
    canvas.style.left=x+'px';canvas.style.top=y+'px';canvas.style.width=size.width+'px';canvas.style.height=size.height+'px';
    if(canvas.width!==width)canvas.width=width;if(canvas.height!==height)canvas.height=height;
    for(const wrapper of canvas.children){
      wrapper.style.width=size.width+'px';wrapper.style.height=size.height+'px';
      const origin=wrapper.querySelector(':scope > [data-hypit-raster-origin]');
      if(origin)origin.style.transform='translate('+(-x)+'px,'+(-y)+'px)';
    }
    // The mix's shared snapshot is captured in the exact same coordinate window.
    if(canvas.dataset.hypitDrawable==='alpha-mix'){
      const snapshot=canvas.children[0].querySelector('canvas[data-hypit-drawable="snapshot"]');
      snapshot.hypitRasterRegion=size;
      if(snapshot.width!==width)snapshot.width=width;if(snapshot.height!==height)snapshot.height=height;
      snapshot.style.cssText='position:absolute;left:'+x+'px;top:'+y+'px;width:'+size.width+'px;height:'+size.height+'px';
      const wrapper=snapshot.children[0];wrapper.style.width=size.width+'px';wrapper.style.height=size.height+'px';
      wrapper.firstElementChild.style.transform='translate('+(-x)+'px,'+(-y)+'px)';
    }
  }
}
refreshPictureGeometry();
`;
