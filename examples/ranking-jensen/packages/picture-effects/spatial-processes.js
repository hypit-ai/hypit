const seconds = time => Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
const easings = ['linear', 'ease-in', 'ease-out', 'ease-in-out'];
const finite = value => typeof value === 'number' && Number.isFinite(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactFields = (value, fields) => object(value) && Object.keys(value).sort().join() === [...fields].sort().join();
const point = value => exactFields(value, ['x', 'y']) && finite(value.x) && finite(value.y);
function validatePath(p) {
  if (!exactFields(p, ['from', 'segments', 'orientToPath']) || !point(p.from) || typeof p.orientToPath !== 'boolean'
    || !Array.isArray(p.segments) || !p.segments.length) throw new Error('Motion path requires a start point and cubic segments.');
  let end = 0;
  for (const segment of p.segments) {
    if (!exactFields(segment, ['end', 'to', 'c1', 'c2', 'easing']) || !finite(segment.end)
      || segment.end <= end || segment.end > 1 || !point(segment.to) || !point(segment.c1) || !point(segment.c2)
      || !easings.includes(segment.easing)) throw new Error('Motion path segments require increasing end fractions, cubic control points and easing.');
    end = segment.end;
  }
  if (end !== 1) throw new Error('Motion path must finish at fraction 1 of its Control duration.');
}
const poseFields = ['x', 'y', 'z', 'rotateX', 'rotateY', 'rotateZ', 'scale'];
const poseLabels = { x:'水平位移',y:'垂直位移',z:'纵深位移',rotateX:'X 轴倾斜',rotateY:'Y 轴倾斜',rotateZ:'平面旋转',scale:'缩放' };
const easingLabels = { linear:'线性', 'ease-in':'缓入', 'ease-out':'缓出', 'ease-in-out':'缓入缓出' };
function validateFlight(p) {
  if (!exactFields(p, ['from', 'to', 'perspective', 'originX', 'originY', 'easing'])
    || ![p.perspective, p.originX, p.originY].every(finite) || p.perspective <= 0 || !easings.includes(p.easing)
    || ![p.from, p.to].every(pose => exactFields(pose, poseFields) && Object.values(pose).every(finite) && pose.scale >= 0)) {
    throw new Error('Perspective flight requires finite poses, nonnegative scales and a positive perspective distance.');
  }
}
const setup = `
const seconds=t=>Number(t.ticks)*t.timeBase.numerator/t.timeBase.denominator;
const ease=(t,kind)=>kind==='ease-in'?t*t*t:kind==='ease-out'?1-(1-t)**3:kind==='ease-in-out'?(t<.5?4*t*t*t:1-(-2*t+2)**3/2):t;
const mix=(a,b,t)=>a+(b-a)*t;
const duration=seconds(data.controlDuration);
const progress=frame=>Math.max(0,Math.min(1,seconds(context.controlPosition('control',frame))/duration));
const matrix=value=>({transform:Array.from(value.toFloat64Array())});
`;
const motionPath = {
  name: 'motion-path', title: '运动轨迹', validate: validatePath,
  parameters: { from: { x: -240, y: 80 }, segments: [{ end: 1, c1: { x: -180, y: -160 }, c2: { x: -40, y: -120 }, to: { x: 0, y: 0 }, easing: 'ease-out' }], orientToPath: false },
  renderBody: `return frame=>{
    const t=progress(frame);let from=data.from,start=0,segment=data.segments[data.segments.length-1];
    for(const next of data.segments){segment=next;if(t<=next.end)break;from=next.to;start=next.end;}
    const q=ease((t-start)/(segment.end-start),segment.easing),u=1-q;
    const coordinate=k=>u*u*u*from[k]+3*u*u*q*segment.c1[k]+3*u*q*q*segment.c2[k]+q*q*q*segment.to[k];
    const tangent=k=>3*u*u*(segment.c1[k]-from[k])+6*u*q*(segment.c2[k]-segment.c1[k])+3*q*q*(segment.to[k]-segment.c2[k]);
    const dx=tangent('x'),dy=tangent('y'),angle=data.orientToPath&&Math.hypot(dx,dy)>1e-9?Math.atan2(dy,dx)*180/Math.PI:0;
    const ox=context.reference.width/2,oy=context.reference.height/2;
    return matrix(new DOMMatrix().translate(coordinate('x')+ox,coordinate('y')+oy).rotate(angle).translate(-ox,-oy));
  };`,
  fields(p) {
    const fields = [number(['from', 'x'], '起点 X', p.from.x), number(['from', 'y'], '起点 Y', p.from.y),
      { id: 'orientToPath', label: '沿轨迹转向', control: 'select', value: String(p.orientToPath), options: [{ value: 'false', label: '保持方向' }, { value: 'true', label: '沿切线' }], operation: value => ({ path: ['orientToPath'], value: value === 'true' }) }];
    p.segments.forEach((s, i) => {
      const base = ['segments', i];
      fields.push(number([...base, 'end'], `段 ${i+1} 结束比例`, s.end, { minimum: 0, maximum: 1, step: .01 }));
      for (const [key, title] of [['c1','控制点 1'],['c2','控制点 2'],['to','终点']]) for (const axis of ['x','y']) {
        fields.push(number([...base,key,axis], `段 ${i+1} ${title} ${axis.toUpperCase()}`, s[key][axis]));
      }
      fields.push(easingField([...base,'easing'], `段 ${i+1} 缓动`, s.easing));
    });
    return fields;
  },
};
const perspectiveFlight = {
  name: 'perspective-flight', title: '透视飞入', validate: validateFlight,
  parameters: { from: { x: -160, y: 60, z: -900, rotateX: -15, rotateY: 65, rotateZ: -12, scale: 1 },
    to: { x: 0, y: 0, z: 0, rotateX: 0, rotateY: 0, rotateZ: 0, scale: 1 }, perspective: 1200, originX: .5, originY: .5, easing: 'ease-out' },
  renderBody: `const projection=new DOMMatrix();projection.m34=-1/data.perspective;
  return frame=>{
    const t=ease(progress(frame),data.easing),p={};for(const key of ['x','y','z','rotateX','rotateY','rotateZ','scale'])p[key]=mix(data.from[key],data.to[key],t);
    const ox=context.reference.width*data.originX,oy=context.reference.height*data.originY;
    return matrix(new DOMMatrix().translate(ox,oy).multiply(projection).translate(p.x,p.y,p.z)
      .rotate(p.rotateX,p.rotateY,p.rotateZ).scale(p.scale,p.scale,p.scale).translate(-ox,-oy));
  };`,
  fields(p) {
    const fields = [number(['perspective'], '透视距离', p.perspective, { minimum: 1 }),
      number(['originX'], '中心 X 比例', p.originX, { step: .01 }), number(['originY'], '中心 Y 比例', p.originY, { step: .01 }), easingField(['easing'], '缓动', p.easing)];
    for (const [end,title] of [['from','起点'],['to','终点']]) for (const key of poseFields) fields.push(number([end,key], `${title} ${poseLabels[key]}`, p[end][key], key==='scale'?{minimum:0,step:.01}:{}));
    return fields;
  },
};
function number(path,label,value,options={}) { return { id:path.join(':'),label,control:'number',value,step:1,...options,operation:value=>({path,value}) }; }
function easingField(path,label,value) { return {id:path.join(':'),label,control:'select',value,options:easings.map(value=>({value,label:easingLabels[value]})),operation:value=>({path,value})}; }
export const spatialProcesses = [motionPath,perspectiveFlight].map(definition=>({
  ...definition,
  project({parameters}) { definition.validate(parameters);return {fields:definition.fields(parameters)}; },
  edit(operation,{parameters}) {
    definition.validate(parameters);
    const allowed=definition.fields(parameters).some(field=>field.id===operation?.path?.join(':'));
    if(!allowed)throw new Error('Unknown spatial effect parameter.');
    const result=structuredClone(parameters);let target=result;for(const key of operation.path.slice(0,-1))target=target[key];target[operation.path.at(-1)]=operation.value;
    definition.validate(result);return result;
  },
  render(_process,{parameters,controlDuration}) {
    definition.validate(parameters);
    if(!(seconds(controlDuration)>0))throw new Error('Spatial animation requires positive Control duration.');
    return {controls:['control'],visual:{html:'{{input:signal}}',spatial:'render',data:{...parameters,controlDuration},setup:setup+definition.renderBody}};
  },
}));
