import * as THREE from 'three';
import { COMMON_FRAG, COMMON_VERT, U } from './env.ts';

const V_BODY = /* glsl */ `
attribute vec4 inst; varying vec3 vW; varying vec3 vN; varying float vR; varying float vY; varying vec3 vLp; uniform float uKeep,uLeaf;
float hh(vec3 p){return fract(sin(dot(p,vec3(12.9898,78.233,37.719)))*43758.5453);}
void main(){
  vec4 I=inst*32767.; float r=hh(I.xyz*.01); float H=I.w*.1; vec3 p=position; float rad=min(H*(.30+.14*r),6.4); bool con=r>.86; if(!con) rad*=mix(.84,1.,uLeaf); vR=r; vY=position.y;
  if(con){ float t=clamp((p.y-.12)/.88,0.,1.); p.xz*=mix(1.25,.18,t)*.62; rad*=.85; H*=1.08; }
  else { float w=.82+.36*hh(position*3.1+I.xyz*.01); p.xz*=w; p.y*=.92+.16*hh(position+I.zxy*.013); }
  float a=r*40.; p.xz=mat2(cos(a),-sin(a),sin(a),cos(a))*p.xz; vec3 q=vec3(p.x*rad,p.y*H,p.z*rad); q.x+=sin(uTime*1.3+I.x*.02+I.z*.013)*.02*H*p.y*p.y; vLp=position;
  if(hh(I.zyx*.017)>uKeep) q*=0.;
  vec4 w=modelMatrix*vec4(I.xyz*.0625+q,1.); vW=w.xyz; vN=normalize(vec3(p.x/max(rad*.4,.1),(position.y-.55)*1.6,p.z/max(rad*.4,.1)));
  gl_Position=projectionMatrix*viewMatrix*w; }`;
const FRAG = COMMON_FRAG + /* glsl */ `
uniform float uA2C; varying vec3 vW; varying vec3 vN; varying float vR; varying float vY; varying vec3 vLp;
void main(){
  bool con=vR>.86; float r2=fract(vR*13.7), r3=fract(vR*31.3); vec3 N=normalize(vN); float bare=con?0.:1.-uLeaf;
  float alpha=1.;
  if(bare>.02){
    ${'' /* winter: limbs and twigs up close, a faint haze of branches from afar */}
    float px=length(dFdx(vW)), ang=atan(vLp.x,vLp.z), crown=smoothstep(.14,.36,vLp.y);
    float l1=abs(fract(ang*3.5+vR*9.)-.5), reach=.62+.6*h11(floor(ang*3.5+vR*9.)+vR*31.);
    float limb=smoothstep(.17,.06,l1)*step(vLp.y,reach), l2=abs(fract(ang*9.3+vR*3.+vLp.y*1.7)-.5), twig=smoothstep(.22,.08,l2)*.55*smoothstep(.3,.62,vLp.y);
    float a=mix(max(limb,twig)*.9+.05,.2,smoothstep(.05,.28,px)); alpha=mix(1.,a,bare*crown);
    if(alpha<.1||(uA2C<.5&&alpha<fract(52.9829*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715)))))) discard;
  }
  vec3 g=mix(vec3(.115,.170,.070),vec3(.185,.225,.095),r2); if(con) g=mix(vec3(.060,.112,.072),vec3(.092,.140,.084),r2);
  vec3 fall=r3<.28?vec3(.62,.20,.07):r3<.55?vec3(.70,.40,.08):r3<.78?vec3(.66,.52,.12):vec3(.42,.30,.12); vec3 spr=mix(vec3(.42,.50,.20),vec3(.82,.55,.60),step(.9,r3));
  if(!con){ g=mix(g,fall,uAutumn*smoothstep(0.,.35,uAutumn+.35-r2*.5)); g=mix(g,spr,uSpring*.6); g=mix(g,mix(vec3(.20,.17,.15),vec3(.27,.23,.20),r2),bare); }
  float ao=mix(.42,1.,smoothstep(.05,.85,vY)); vec3 alb=mix(g,vec3(.86,.89,.93),uSnow*smoothstep(.1,.8,N.y)*(con?.75:.5)); alb*=.9+.2*h21(floor(vLp.xy*9.)+vR*77.);
  vec3 c=lit(alb,N,vW,ao); float back=pow(max(dot(normalize(vW-cameraPosition),uSunDir),0.),3.); c+=g*uSunCol*back*.35*(1.-bare);
  c+=vec3(1.,.72,.42)*alb*uLamps*.10*(1.-vY);
  if(uXray>.01) c=mix(c,c*.25,uXray);
  gl_FragColor=vec4(fog(c,vW,cameraPosition),alpha);
}`;
export const treeUniforms = { uKeep: { value: 1 }, uA2C: { value: 1 } };
export const treeMaterial = new THREE.ShaderMaterial({ uniforms: { ...U, ...treeUniforms }, vertexShader: COMMON_VERT + V_BODY, fragmentShader: FRAG, alphaToCoverage: true });
export const treeDepth = new THREE.ShaderMaterial({
  uniforms: { ...U, ...treeUniforms }, vertexShader: COMMON_VERT + V_BODY,
  fragmentShader: 'precision highp float; uniform float uLeaf; varying vec3 vLp; varying float vR; void main(){ if(vR<=.86&&vLp.y>.2&&fract(52.9829*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))))<(1.-uLeaf)*.72) discard; }', colorWrite: false,
});
export function treeGeometry(detail: number): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(detail ? 0.62 : 0.68, detail), p = g.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) { const y = p.getY(i); p.setXYZ(i, p.getX(i) * 1.55, 0.58 + y * 0.68, p.getZ(i) * 1.55); }
  const t = new THREE.CylinderGeometry(0.07, 0.11, 0.34, 5, 1, true).toNonIndexed(); t.translate(0, 0.1, 0);
  if (!detail) return new THREE.BufferGeometry().setAttribute('position', p);
  const a = p.array as Float32Array, b = t.getAttribute('position').array as Float32Array, out = new Float32Array(a.length + b.length); out.set(a); out.set(b, a.length);
  const r = new THREE.BufferGeometry(); r.setAttribute('position', new THREE.BufferAttribute(out, 3)); return r;
}

export const lampMaterial = new THREE.ShaderMaterial({
  uniforms: { ...U }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  vertexShader: COMMON_VERT + `uniform float uPx; varying float vA; void main(){ vec4 w=modelMatrix*vec4(position.xyz,1.); float hd=position.w*32767.; if(hd>.5){ float a=radians(hd-1.); w.xz+=vec2(cos(a),-sin(a))*1.75; w.y+=7.85; } else w.y+=4.2; vec4 mv=viewMatrix*w; gl_Position=projectionMatrix*mv; float s=2.4/(uPx*-mv.z); gl_PointSize=clamp(s,1.6,22.); vA=min(1.,s/1.6); }`,
  fragmentShader: `precision highp float; uniform float uLamps; varying float vA; void main(){ vec2 p=gl_PointCoord*2.-1.; float d=dot(p,p); if(d>1.) discard; gl_FragColor=vec4(vec3(1.,.70,.40)*(exp(-d*5.)*1.2+exp(-d*28.)*3.2)*uLamps*vA,1.); }`,
});

/** A street lamp as an object, in two kinds that share one mesh. The roadway kind is a tall pole with an arm over the
 *  road and a head (local +X is the way the arm points). The lantern kind, drawn where a lamp has no heading, is a short
 *  dark post with a glass lantern on top, as on a campus or in a park. `part`: 0 pole, 1 arm, 2 head, 3 lantern glass, 4 lantern metal. */
export function lampPostGeometry(): THREE.BufferGeometry {
  const cyl = (r0: number, r1: number, y0: number, y1: number, n = 8) => { const g = new THREE.CylinderGeometry(r1, r0, y1 - y0, n).toNonIndexed(); g.translate(0, (y0 + y1) / 2, 0); return g; };
  const pole = cyl(0.1, 0.06, 0, 8, 6);
  const arm = new THREE.CylinderGeometry(0.04, 0.04, 1.75, 5).toNonIndexed(); arm.rotateZ(Math.PI / 2); arm.translate(0.9, 8.02, 0);
  const head = new THREE.BoxGeometry(0.78, 0.13, 0.3).toNonIndexed(); head.translate(1.75, 7.98, 0);
  const LY = 3.7; // top of the lantern post
  const parts: [THREE.BufferGeometry, number][] = [[pole, 0], [arm, 1], [head, 2],
    [cyl(0.2, 0.15, 0, 0.5), 4], [cyl(0.09, 0.17, LY - 0.05, LY + 0.2), 4], // plinth at the foot, collar under the glass
    [cyl(0.17, 0.29, LY + 0.2, LY + 0.62), 3], [cyl(0.29, 0.23, LY + 0.62, LY + 0.86), 3], // the glass, widest two thirds up
    [cyl(0.3, 0.2, LY + 0.86, LY + 0.96), 4], [cyl(0.2, 0.03, LY + 0.96, LY + 1.14), 4]]; // cap and finial
  const n = parts.reduce((s, g) => s + g[0].getAttribute('position').count, 0), pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), part = new Float32Array(n); let o = 0;
  for (const [g, k] of parts) { const c = g.getAttribute('position').count; pos.set(g.getAttribute('position').array as Float32Array, o * 3); nor.set(g.getAttribute('normal').array as Float32Array, o * 3); part.fill(k, o, o + c); o += c; }
  return new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(pos, 3)).setAttribute('normal', new THREE.BufferAttribute(nor, 3)).setAttribute('part', new THREE.BufferAttribute(part, 1));
}
export const lampPostMaterial = new THREE.ShaderMaterial({
  uniforms: { ...U },
  vertexShader: COMMON_VERT + /* glsl */ `attribute vec4 inst; attribute float part; varying vec3 vW; varying vec3 vN; varying float vPart; varying float vLan; varying vec2 vL;
void main(){ vec4 I=inst*32767.; vec3 p=position, nn=normal; bool lantern=I.w<.5; vPart=part; vLan=lantern?1.:0.; vL=position.xz;
  if(lantern){ if(part<.5){ p.y*=.4625; p.xz*=1.15; } else if(part<2.5) p=vec3(0.); } else if(part>2.5) p=vec3(0.);
  float a=radians(I.w-1.), ca=cos(a), sa=sin(a); vec3 q=vec3(p.x*ca+p.z*sa,p.y,-p.x*sa+p.z*ca); vN=vec3(nn.x*ca+nn.z*sa,nn.y,-nn.x*sa+nn.z*ca);
  vec4 w=modelMatrix*vec4(I.xyz*.0625+q,1.); vW=w.xyz; gl_Position=projectionMatrix*viewMatrix*w; }`,
  fragmentShader: COMMON_FRAG + /* glsl */ `varying vec3 vW; varying vec3 vN; varying float vPart; varying float vLan; varying vec2 vL;
void main(){ vec3 N=normalize(vN); bool glass=vPart>2.5&&vPart<3.5, metal=vPart>3.5, lens=vPart>1.5&&vPart<2.5&&N.y<-.5;
  // lantern glass is ribbed by a dark cage: eight bars round it
  float bar=glass?smoothstep(.80,.93,abs(cos(atan(vL.y,vL.x)*4.))):0.;
  vec3 base=lens?vec3(.78,.76,.70):glass?mix(vec3(.86,.90,.84),vec3(.07,.08,.08),bar):metal?vec3(.07,.08,.08):(vLan>.5?vec3(.07,.08,.08):vec3(.20,.21,.22));
  vec3 c=lit(base,N,vW,1.);
  if(lens) c+=vec3(1.,.74,.45)*uLamps*2.6; else if(glass) c+=vec3(1.,.86,.62)*uLamps*2.2*(1.-bar); else c+=vec3(1.,.72,.42)*uLamps*.02;
  gl_FragColor=vec4(fog(c,vW,cameraPosition),1.); }`,
});

