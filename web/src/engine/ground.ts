import * as THREE from 'three';
import { COMMON_FRAG, COMMON_VERT, U } from './env.ts';

// index order must match MAT in tools/bake/bake.py  [day colour]
const PAL: [string, string][] = [
  ['land', '#cdc5b3'], ['park', '#a3b57c'], ['wood', '#869b68'], ['grass', '#adbb85'], ['pitch', '#93b070'], ['cemetery', '#a9b68c'], ['golf', '#a6ba7d'], ['beach', '#e6d8b4'], ['wetland', '#a5ad84'], ['rock', '#b3ada2'],
  ['residential', '#c9c4ae'], ['commercial', '#d4cabb'], ['industrial', '#c9c3b8'], ['campus', '#d2cfb4'], ['railyard', '#b8b0a3'], ['construction', '#cdb997'], ['parking', '#b9b4aa'], ['plaza', '#d9cbb3'], ['aerodrome', '#b9bd96'], ['apron', '#bdb9b0'],
  ['pier', '#b39f84'], ['seawall', '#a1988a'], ['track', '#b56a50'], ['playground', '#cdb58b'], ['scrub', '#9ba878'], ['reserve', '#9fb07c'], ['pool', '#6fb7c4'], ['sidewalk', '#c3bbac'], ['footpath', '#d6cbb4'], ['service', '#a19b90'],
  ['street', '#86837f'], ['avenue', '#7a7774'], ['highway', '#6f6d6b'], ['runway', '#6e6f72'], ['taxiway', '#8a8987'], ['rail', '#8d8274'], ['breakwater', '#9c948a'], ['water', '#4f7f8e'], ['deckside', '#b2aca2'], ['busway', '#a0685a'], ['concourse', '#c8c0b0'],
];
const col = PAL.map(([, c]) => { const k = new THREE.Color(c); return new THREE.Vector3(k.r, k.g, k.b); });
export const MATS = Object.fromEntries(PAL.map(([n], i) => [n, i]));

const VERT = COMMON_VERT + /* glsl */ `
attribute vec4 pos4; attribute vec4 attr; varying vec3 vW; varying float vAlong; varying float vMat; varying float vW8; varying float vInfo; varying float vAcross; varying vec2 vL;
void main(){ vec4 A=floor(attr*255.+.5); vec4 w=modelMatrix*vec4(pos4.xyz,1.); vW=w.xyz; vL=pos4.xz*2047.9375; vMat=A.x; vAcross=A.y/127.5-1.; vW8=A.z*.25; vInfo=A.w; vAlong=pos4.w*8191.75; gl_Position=projectionMatrix*viewMatrix*w; }`
  ;

const FRAG = COMMON_FRAG + /* glsl */ `
varying vec3 vW; varying float vAlong; varying float vMat; varying float vW8; varying float vInfo; varying float vAcross; varying vec2 vL;
uniform vec3 uPal[41]; uniform vec4 uSim; uniform float uMode; uniform vec2 uFarO; uniform float uMaskLo;
float band(float x,float c,float w,float aa){return 1.-smoothstep(w,w+aa,abs(x-c));}
${'' /* a line from ro along rd against a box: how far along it leaves the box (-1 = misses), and the face it leaves by */}
${'' /* how far a point is from a car (negative inside), in the car's own frame: x forward, y up, z across. A box with rounded edges is the building block. */}
float rbox(vec3 p,vec3 b,float r){ vec3 q=abs(p)-b+r; return length(max(q,0.))+min(max(q.x,max(q.y,q.z)),0.)-r; }
float carD(vec3 p,float L,float W,float big){
  vec2 wq=vec2(abs(p.x)-L*(big>.5?.68:.62),p.y-.34); float wheel=max(length(wq)-.34,abs(abs(p.z)-(W-.13))-.12);
  if(big>.5) return min(wheel,min(rbox(p-vec3(-L*.22,1.62,0.),vec3(L*.77,1.2,W),.06),rbox(p-vec3(L*.78,1.2,0.),vec3(L*.21,.86,W-.05),.22)));
  float body=rbox(p-vec3(0.,.56,0.),vec3(L,.32,W),.2);
  ${'' /* the cabin narrows towards the roof, so the windscreen and rear window lean in */}
  float h=clamp((p.y-.82)/.62,0.,1.); float cab=rbox(p-vec3(-L*.1+h*.12,1.12,0.),vec3(L*.56-h*.55,.34,W-.06-h*.16),.16);
  float k=.1, hh=clamp(.5+.5*(cab-body)/k,0.,1.); return min(wheel,mix(cab,body,hh)-k*hh*(1.-hh));
}
float boxT(vec3 ro,vec3 rd,vec3 lo,vec3 hi,out vec3 nl){ vec3 t0=(lo-ro)/rd,t1=(hi-ro)/rd,tn=min(t0,t1),tf=max(t0,t1); float a=max(max(tn.x,tn.y),max(tn.z,0.)),b=min(tf.x,min(tf.y,tf.z)); nl=vec3(0.,1.,0.); if(b<a) return -1.; nl=b==tf.y?vec3(0.,sign(rd.y),0.):b==tf.x?vec3(sign(rd.x),0.,0.):vec3(0.,0.,sign(rd.z)); return b; }
void main(){
  int m=int(vMat+.5);
#ifdef CARS_ONLY
  float simk=uSim.w>.5?smoothstep(uSim.z-90.,uSim.z,distance(vW.xz,uSim.xy)):1.;
  if(!(uTrafficOn>.5&&m>=30&&m<=32&&vInfo<127.5)||simk<.01) discard;
#endif
  float cov=0.;
  ${'' /* far tiles give way, cell by cell, to loaded near tiles */}
  REFLCLIP
  ${'' /* a distant tile draws only inside its own square: a road strip ends square across its road, so it pokes past the edge, and there the mask cannot hide it from the detailed tile beside it */}
  if(uMode>1.5&&(farMasked(vL,uMaskLo)||max(abs(vL.x),abs(vL.y))>2000.)) discard;
  float px=max(length(dFdx(vW)),length(dFdy(vW)));
  vec3 alb=uPal[m]; vec3 N=terrainN(vW.xz,2.1); float rough=noise(vW.xz*.011)*.6+noise(vW.xz*.0017)*.4; vec3 emit=vec3(0.); float road=0.;
  bool veg=(m>=1&&m<=6)||m==8||m==18||m==24||m==25;
  if(m==21||m==38||m==20&&abs(normalize(cross(dFdx(vW),dFdy(vW))).y)<.4){ N=normalize(cross(dFdx(vW),dFdy(vW))); if(m==21) alb*=.82+.18*step(.12,fract(vW.y*.8)); }
  if(veg||m==10||m==13){
    float g=veg?1.:.35; float s=noise(vW.xz*.05);
    vec3 dorm=mix(vec3(.47,.45,.29),vec3(.40,.41,.27),s); alb=mix(alb,dorm,(1.-uGrass)*.5*g);
    if(m==2||m==24||m==25) alb=mix(alb,mix(vec3(.44,.25,.09),vec3(.50,.36,.12),s),uAutumn*uLeaf*.4);
    alb*=.86+.26*rough; if(m==4&&px<2.) alb*=.97+.06*step(.5,fract(dot(vW.xz,vec2(.7,.7))*.1));
  } else if(m==0||m==11||m==12||m==15||m==16) alb*=.93+.13*rough;
  if(m==20){ alb*=.9+.14*step(.5,fract(vW.x*.35+vW.z*.2))*smoothstep(1.5,.2,px); }
  if(m==7) alb*=.95+.1*rough;
  if(m>=28&&m<=34||m==39){
    road=1.; float ax=abs(vAcross), hw=vW8*.5, d=vAcross*hw, aa=px*.9; float n=floor(mod(vInfo,8.)+.5), one=step(15.5,mod(vInfo,32.));
    alb*=.94+.1*noise(vW.xz*.021);
    ${'' /* 64 in the info byte: the strip lies under a junction and carries no lane lines */}
    if(m>=30&&m<=32&&mod(vInfo,128.)<63.5){
      float vis=smoothstep(1.3,.25,px), dash=step(.6,fract(vAlong/12.)); vec3 wl=vec3(.93,.91,.86), yl=vec3(.86,.66,.2);
      float lw=(hw*2.-(m==32?2.4:m==31?1.6:2.))/max(n,1.);
      if(n>1.5){ for(float k=1.;k<n;k++){ float c=-lw*n*.5+lw*k; bool ctr=one<.5&&abs(k-floor(n*.5))<.1; if(ctr) alb=mix(alb,yl,(band(d,c-.16,.05,aa)+band(d,c+.16,.05,aa))*.8*vis*step(30.5,float(m)+.6)); else alb=mix(alb,wl,band(d,c,.07,aa)*dash*.75*vis); } }
      if(m>=31) alb=mix(alb,wl,band(abs(d),hw-.55,.07,aa)*.5*vis);
    }
    ${'' /* 8 in the info byte: a painted pedestrian crossing. Bars 60 cm wide along the traffic, every 1.2 m across the road; far off they blur to an even pale band */}
    if(m>=30&&m<=32&&mod(vInfo,16.)>7.5){ float f=abs(fract(d/1.2+.5)-.5)*1.2; float bar=(1.-smoothstep(.3-aa,.3+aa,f))*step(abs(d),hw-.35); alb=mix(alb,vec3(.93,.91,.86),bar*.82*smoothstep(9.,3.,px)); }
    if(m==33){ float c=band(d,0.,.45,aa)*step(.45,fract(vAlong/60.)); alb=mix(alb,vec3(.95),max(c,band(abs(d),hw-1.2,.4,aa))*.8*smoothstep(6.,1.,px)); float el=step(.93,fract(vAlong/60.))*step(.96,ax); emit+=vec3(1.,.95,.7)*el*uLamps*6.; }
    else if(m==34){ alb=mix(alb,vec3(.8,.62,.15),band(d,0.,.18,aa)*.8*smoothstep(2.5,.5,px)); float el=step(.9,fract(vAlong/30.))*step(.93,ax); emit+=vec3(.15,.35,1.)*el*uLamps*3.; }
    if(m==39) alb=mix(vec3(.52,.36,.31),vec3(.45),.35);
  }
  if(m==35){ road=.3; float vis=smoothstep(1.4,.3,px); float tie=step(.55,fract(vAlong/1.6)); float ra=band(abs(vAcross*1.5),.72,.06,px*.6); alb=mix(mix(alb,vec3(.50,.46,.40),.5),mix(vec3(.52,.47,.41)*(.75+.35*tie),vec3(.40,.38,.37),ra),vis); }
  ${'' /* winter */}
  float plow=road>.5?mix(.55,.12,smoothstep(28.5,31.5,float(m))):1.; float sn=uSnow*plow*smoothstep(.2,.75,N.y)*(.72+.28*smoothstep(.2,.7,rough)); if(m==26||m==37) sn*=.15;
  alb=mix(alb,vec3(.86,.88,.92),clamp(sn,0.,1.)); alb*=1.-.34*uWet*(1.-sn)*(road>.5||!veg?1.:.45);
  vec3 c=lit(alb,N,vW,1.);
  if(uWet>.02&&!veg&&sn<.5){ vec3 V=normalize(cameraPosition-vW); vec3 R=reflect(-V,normalize(N+vec3(noise(vW.xz*.09)-.5,0.,noise(vW.zx*.09+.4)-.5)*.05)); float fr=.03+.6*pow(1.-max(V.y,0.),5.); c+=sky(R)*fr*uWet*(road>.5?1.:.35); }
  ${'' /* street lamps */}
  if(road>.5&&m!=33&&m!=34&&uLamps>.01){
    float q=.74+.26*smoothstep(.2,.8,noise(vW.xz*.016)); ${'' /* a street lit from end to end, a little brighter in broad soft patches. The patches are placed by where the ground is in the world, not by how far along its own strip a street is: two strips that overlap in a junction then carry the same light there, and the end of one does not show as a square patch on the other */}
    ${'' /* arterials carry the light; side streets are dim; paths in parks are dark */}
    float far=smoothstep(1.,6.,px), lum=mix(q,.24,far), k=m==28?0.:m==29?.13:m==30?.56:m==31?.98:m==39?.6:1.;
    vec3 lc=m==32?vec3(1.,.70,.40):mix(vec3(1.,.62,.30),vec3(1.,.83,.60),smoothstep(.35,.65,noise(vW.xz*.0006+.37)));
    emit+=lc*lum*k*uLamps*.8*(alb+.12);
  } else if(uLamps>.01&&(m==27||m==16||m==17||m==19||m==20||m==11)) emit+=vec3(1.,.75,.5)*alb*uLamps*(m==19?.22:m==27?.09:.045);
  ${'' /* representative traffic: simulated, density follows observed/typical conditions */}
#ifndef NO_CARS
  ${'' /* inside uSim's circle the cars are real objects (live/traffic.ts), so none are painted here */}
  if(uTrafficOn>.5&&m>=30&&m<=32&&vInfo<127.5&&!(uSim.w>.5&&distance(vW.xz,uSim.xy)<uSim.z-90.)){
    float n=max(1.,floor(mod(vInfo,8.)+.5)), one=step(15.5,mod(vInfo,32.)), hw=vW8*.5, lw=(hw*2.-(m==32?2.4:m==31?1.6:2.))/n, d=vAcross*hw+lw*n*.5, ln=floor(d/lw);
    ${'' /* the road's own directions in the world, from how the strip's coordinates change across the screen; the eye; and how close we are */}
    vec2 ax=dFdx(vW.xz), ay=dFdy(vW.xz), fa=vec2(dFdx(vAlong),dFdy(vAlong)), fc=vec2(dFdx(vAcross),dFdy(vAcross)); float det=ax.x*ay.y-ax.y*ay.x; det=abs(det)<1e-9?1e-9:det;
    vec2 T=normalize(vec2(fa.x*ay.y-ax.y*fa.y,ax.x*fa.y-fa.x*ay.x)/det+1e-6), Bx=normalize(vec2(fc.x*ay.y-ax.y*fc.y,ax.x*fc.y-fc.x*ay.x)/det+1e-6);
    vec3 E=normalize(cameraPosition-vW); float near3=smoothstep(2.4,1.1,px), best=-1.; vec3 bc=vec3(0.);
    ${'' /* this lane's car, and the car in the lane towards the eye, which can stand in front of this piece of road */}
    for(int k=0;k<2;k++){
      float l2=ln+(k==0?0.:(dot(E.xz,Bx)>0.?1.:-1.)); if(l2<0.||l2>=n||(k==1&&near3<.01)) continue;
      float dir=one>.5?1.:(l2>=n*.5?1.:-1.); float spd=(m==32?24.:m==31?10.:7.5)*(.9+.2*h11(l2+3.)); float gap=m==32?42.:m==31?38.:74.;
      float s=dir*vAlong-uTime*spd; float cell=floor(s/gap); float r=h21(vec2(cell+l2*17.,floor(mod(vInfo,64.))+7.)); float den=uTraffic*(m==32?.95:m==31?.7:.42);
      if(r<den){
        float o=fract(s/gap)*gap-gap*.5+(h11(cell*3.7+l2)-.5)*gap*.4, x=d-(l2+.5)*lw, big=step(.93,h11(cell+9.)); float L=2.25+big*2.35, W=.92+big*.25;
        float pc=h11(cell*7.3+l2*1.9); vec3 cc=pc<.22?vec3(.86,.86,.84):pc<.37?vec3(.07,.07,.08):pc<.52?vec3(.34,.36,.38):pc<.66?vec3(.62,.64,.66):pc<.76?vec3(.50,.06,.05):pc<.86?vec3(.07,.15,.36):pc<.91?vec3(.10,.24,.17):pc<.96?vec3(.60,.52,.40):vec3(.80,.56,.08);
        if(k==0){
          float vis=smoothstep(2.6,.9,px); float body=(1.-smoothstep(L-.1,L+px*.6,abs(o)))*(1.-smoothstep(W-.1,W+px*.6,abs(x)));
          float sh=(1.-smoothstep(L,L+.7+px,abs(o+.3)))*(1.-smoothstep(W,W+.7+px,abs(x-.3))); c*=1.-sh*.5*vis; cov=max(cov,sh*.5*vis);
          float cab=(1.-smoothstep(1.1,1.2,abs(o+.2)))*(1.-smoothstep(.7,.8,abs(x))); c=mix(c,lit(mix(cc,vec3(.05,.06,.08),cab*.55),vec3(0.,1.,0.),vW,1.),body*vis*(1.-near3)); cov=max(cov,body*vis*(1.-near3));
          ${'' /* head and tail lamps */}
          float dd=max(0.,o-L), wv=.6+dd*.17; float hl=exp(-dd/3.6-x*x/(wv*wv))*step(L-.3,o)*.5; ${'' /* a pool of light that widens and fades ahead of the car, not a bright bar */} float tl=exp(-pow((o+L)/1.1,2.)-x*x*.9); float gl=max(uLamps,uWet*.35); float kk=mix(1.,2.1,smoothstep(1.,5.,px));
          emit+=(vec3(1.,.92,.76)*hl*.8+vec3(1.,.06,.03)*tl*.9)*gl*kk; cov=max(cov,min(1.,(hl*.8+tl*.9)*gl*kk));
        }
        if(near3>.01){
          ${'' /* up close the car is a solid shape: follow the line from the eye down to this piece of road and stop where it meets the car */}
          vec3 rd=vec3(dir*dot(E.xz,T),max(E.y,.06),dot(E.xz,Bx)); rd=normalize(rd+step(abs(rd),vec3(1e-4))*1e-4); vec3 ro=vec3(o,0.,x), nb;
          float H=big>.5?2.85:1.5, t1=boxT(ro,rd,vec3(-L-.06,0.,-W-.06),vec3(L+.06,H,W+.06),nb);
          if(t1>0.){
            float t=t1, dd=1.; for(int q=0;q<22;q++){ dd=carD(ro+rd*t,L,W,big); if(dd<.012||t<0.) break; t-=dd*.85; }
            if(dd<.03&&t>=0.&&t>best){
              vec3 hp=ro+rd*t; vec2 e2=vec2(.012,0.); vec3 nl=normalize(vec3(carD(hp+e2.xyy,L,W,big)-carD(hp-e2.xyy,L,W,big),carD(hp+e2.yxy,L,W,big)-carD(hp-e2.yxy,L,W,big),carD(hp+e2.yyx,L,W,big)-carD(hp-e2.yyx,L,W,big)));
              vec3 col=cc, glow=vec3(0.); float shine=.35, glass=0.;
              vec2 wq=vec2(abs(hp.x)-L*(big>.5?.68:.62),hp.y-.34); float wr=length(wq);
              if(wr<.36&&abs(hp.z)>W-.3&&hp.y<.7){ col=wr<.17?vec3(.55,.56,.58):vec3(.025); shine=wr<.17?.3:0.; }
              else if(big>.5){
                if(hp.x<L*.56) { col=mix(vec3(.84,.84,.82),cc,step(.6,h11(cell*4.3))); shine=.08; }
                else if(hp.y>1.2&&nl.y<.75&&(nl.x>.4||abs(hp.x-L*.8)<L*.12)) glass=1.;
              } else if(hp.y>.88&&nl.y<.78){
                ${'' /* windows all round, with posts at the corners and between the doors */}
                float post=step(abs(hp.x+L*.12),.05)*step(.5,abs(nl.z))+step(.42,abs(nl.x))*step(.42,abs(nl.z)); glass=1.-min(post,1.);
              }
              if(glass<.5&&abs(hp.x)>L-.16&&hp.y>.5&&hp.y<.78&&abs(hp.z)>W*.42){ bool front=hp.x>0.; col=front?vec3(.92,.90,.82):vec3(.55,.04,.03); glow=(front?vec3(1.,.93,.78):vec3(1.,.06,.03))*max(uLamps,uWet*.35)*1.4; shine=.5; }
              else if(glass<.5&&hp.y<.36&&wr>=.36) col*=.5;
              if(glass>.5){ col=vec3(.045,.06,.08); shine=.9; }
              vec3 Nw=normalize(vec3(T.x*nl.x*dir+Bx.x*nl.z,nl.y,T.y*nl.x*dir+Bx.y*nl.z));
              float fr=pow(1.-max(dot(Nw,E),0.),3.), day=smoothstep(-.05,.15,uSunDir.y), sp=pow(max(dot(Nw,normalize(uSunDir+E)),0.),60.)*day;
              best=t; bc=lit(col,Nw,vW,mix(.55,1.,smoothstep(.1,.7,hp.y)))+uSkyCol*(fr*.22+glass*.10)*shine*(.25+.75*day)+uSunCol*sp*shine*.5+glow;
            }
          }
        }
      }
    }
    if(best>=0.){ c=mix(c,bc,near3); cov=max(cov,near3); }
  }
#endif
  c+=emit;
  if(uXray>.01){ float g=max(0.,1.-abs(fract(vW.x/200.)-.5)*200./max(px*1.2,.6))*0.; c=mix(c,c*.32+vec3(.012,.018,.026),uXray); }
#ifdef CARS_ONLY
  ${'' /* the pass that draws only the traffic, over every road surface: a car is never hidden by the strip of the street it crosses */}
  cov*=simk; if(cov<.02) discard;
  gl_FragColor=vec4(fog(c,vW,cameraPosition),cov);
#else
  gl_FragColor=vec4(fog(c,vW,cameraPosition),1.);
#endif
}`;

export function groundMaterial(mode: 'base' | 'overlay' | 'structure' | 'far' | 'faroverlay', cars = false) {
  const far = mode.startsWith('far'), ov = mode === 'overlay' || mode === 'faroverlay';
  const m = new THREE.ShaderMaterial({
    uniforms: { ...U, uPal: { value: col }, uMode: { value: far ? 2 : 0 }, uMaskLo: { value: 0 }, uFarO: { value: new THREE.Vector2() } },
    vertexShader: VERT, fragmentShader: FRAG, side: mode === 'structure' || mode === 'base' || mode === 'far' ? THREE.DoubleSide : THREE.FrontSide,
  });
  // near tiles draw their road surfaces without traffic, then the traffic alone in a second pass (cars = true)
  if (cars) { m.defines = { CARS_ONLY: 1 }; m.transparent = true; m.depthWrite = false; m.side = THREE.FrontSide; } else if (mode === 'overlay' || mode === 'structure') m.defines = { NO_CARS: 1 };
  if (ov) { m.depthWrite = false; m.polygonOffset = true; m.polygonOffsetFactor = -1.5; m.polygonOffsetUnits = -6; }
  else if (mode === 'structure') { m.polygonOffset = true; m.polygonOffsetFactor = -1; m.polygonOffsetUnits = cars ? -1700 : -1600; }
  else { m.polygonOffset = true; m.polygonOffsetFactor = 1; m.polygonOffsetUnits = 4; }
  return m;
}
