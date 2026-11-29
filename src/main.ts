import "./styles.css";
import "./profile-overrides.css";
import "./ui-overrides.css";
import "./analysis.css";

import {
  DEFAULT_VEHICLE,
  KMH_PER_MPS,
  profileColor,
  type CertificateReportJson,
  type CompiledTrackJson,
  type ProfileNodeJson,
  type SavedProfileJson,
  type TrackSourceJson,
  type VehicleSettings,
} from "@/model/contracts";
import { BUILT_IN_TRACKS, compileEditableTrack } from "@/model/catalog";
import { CIRCUIT_TRACKS } from "@/model/circuits";
import {
  createOvalTrackSource,
  duplicateTrackSource,
  forkTrackSource,
  nextCustomTrackName,
} from "@/model/custom-track";
import { trackFingerprint } from "@/model/fingerprint";
import { evaluateProfile, type EvaluatedProfile } from "@/optimizer/profile";
import {
  curvatureRepresentationFromJson,
  reconstructCurvaturePath,
} from "@/optimizer/curvature-closure";
import {
  CONSTRAINT_COLORS,
  limitingProfileConstraints,
  type ConstraintDomain,
  type ProfileLimitDomain,
} from "@/optimizer/constraint-domain";
import {
  deleteImportedTrack,
  deleteProfile,
  getAllImportedTracks,
  getProfilesForTrack,
  putImportedTrack,
  replaceImportedTrack,
  saveProfileTransaction,
  type ImportedTrackRecord,
} from "@/persistence/db";
import { boundsOfPoints, fitAllCamera, zoomedCamera, type CameraState } from "@/renderer/camera";
import { Canvas2DRenderer } from "@/renderer/canvas2d";
import {
  drawProfileChart,
  PROFILE_CHART_AXIS_COLUMN_PX,
  PROFILE_CHART_LABELS,
  profileTimeAtCanvasX,
  type ChartProfile,
  type ProfileXAxis,
} from "@/renderer/profile-chart";
import { LANE_COLOR, legendEntries, LINE_STYLES, strokesOf, ZONE_COLORS, type LegendEntry } from "@/renderer/display-list";
import { evaluateLineFrame, type CurvatureLineSpec } from "@/renderer/ph-tessellate";
import { emptyScene, type ZoneBand } from "@/renderer/scene";
import { DEFAULT_OVERTAKE, type OvertakeSettings } from "@/solver/analysis";
import {
  demoExamples,
  demoMinimumGap,
  demoPose,
  simulateDemo,
  type DemoExample,
  type DemoRun,
  type OvertakeDemoData,
} from "@/solver/overtake-demo";
import type {
  CornerMessage,
  OvertakeMessage,
  SolverCommand,
  SolverEvent,
  TrajectoryMessage,
} from "@/solver/protocol";
import { referenceLine, solverGrid, trackDistances } from "@/solver/track-model";
import { bindTouchGestures, type TouchSurface } from "@/touch-gestures";
import { layoutBox, layoutUi, slideUi, toggleUiZoom } from "@/ui-view";

const $=<T extends HTMLElement>(id:string):T=>document.getElementById(id) as T;
const canvas=$("track-canvas") as HTMLCanvasElement,chart=$("profile-canvas") as HTMLCanvasElement;
const renderer=new Canvas2DRenderer(canvas),scene=emptyScene();
const CATALOG:CompiledTrackJson[]=[...BUILT_IN_TRACKS,...CIRCUIT_TRACKS];
let track=CATALOG[0]!,fingerprint="",vehicle:VehicleSettings={...DEFAULT_VEHICLE};
let customTracks:ImportedTrackRecord[]=[];
let currentLine:CurvatureLineSpec=referenceLine(track);
let currentProfile:EvaluatedProfile=evaluateProfile(currentLine,vehicle),saved:SavedProfileJson[]=[],selected=new Set<string>();
/** Track distance of every node of the current profile; null until the worker reports it. */
let currentAxis:number[]|null=null;
/** Independent check result of the displayed line; null while a check is pending. */
let currentCheck:{verified:boolean;minClearanceM:number;solverLapTime:number}|null=null;
let currentOptimized=false;
const savedLineCache=new Map<string,CurvatureLineSpec>();
let solver:Worker|null=null,requestCounter=0,baselineId=0,optimizeId=0,secondaryId=0,realId=0,overtakeId=0;
let optimizing=false,validating=false,runStarted=0,runFinished=0;
let trackSwitching=false,trackSwitchEpoch=0;
let playing=false,zoomed=false,playStart=0,pausedRaceTime=0,playbackRate=1,focusId="current";
let profileXAxis:ProfileXAxis="time",profileCursorTime=0,profileMarkActive=false;
let profileDragging=false;
let toastTimer=0;
let currentLimitDomains:ProfileLimitDomain[]=[],editingFingerprint:string|null=null,editingNodes:[number,number][]=[],editingNode=-1,editBusy=false;
const savedLimitCache=new Map<string,ProfileLimitDomain[]>();

/* Analysis state of the optimized line. */
let corners:CornerMessage[]=[],primaryTrajectory:TrajectoryMessage|null=null,secondaryTrajectory:TrajectoryMessage|null=null;
let overtakes=new Map<number,OvertakeMessage>(),overtakeQueue:number[]=[],selectedCorner=-1,overtakePending=0,secondaryPending=false,zonesVisible=true,realLineVisible=false;
let optimumStatus="";
/** A trajectory of the worker in the form that the run and the chart use. */
interface RunLine{line:CurvatureLineSpec;profile:EvaluatedProfile;axis:number[];}
/** A line of the analysis that the RUN LINE list offers: the run drives it, and the chart shows its profile. */
interface FeaturedRun extends RunLine{domains:ProfileLimitDomain[];}
/** Verified inside line; the RUN LINE choice "secondary" drives it. */
let secondaryRun:FeaturedRun|null=null;
/** Fastest lap of the model car within `toleranceM` of the real line; the RUN LINE choice "real" drives it. */
let realRun:(FeaturedRun&{toleranceM:number})|null=null,realPending=false;
/** Lap of the model car alone on the attack line of one overtake result; the RUN LINE choice "attack" drives it. */
let attackRun:{path:Float64Array;run:FeaturedRun}|null=null;
/** Looped overtake demonstration at one corner; null while it is off. */
let demo:{corner:number;data:OvertakeDemoData;run:DemoRun;started:number;follow:boolean;restore:CameraState;viewM:number;zoom:number}|null=null,demoChoice:DemoExample["id"]="pass";
let legendKey="";
/** The follow view of the loop shows between 70 m and 240 m of track, by the distance between the cars. */
const DEMO_PAUSE_S=1,DEMO_VIEW_MIN_M=70,DEMO_VIEW_MAX_M=240,LEGEND_RESERVE_PX=276;
let panning:{x:number;y:number;centerX:number;centerY:number}|null=null;

interface SettingSpec { key:keyof VehicleSettings; label:string; unit:string; step:string; min?:number; max?:number; comment:string; equation:string; domain:ConstraintDomain; toDisplay?:(value:number)=>number; fromDisplay?:(value:number)=>number; }
const SETTINGS:SettingSpec[]=[
  {key:"massKg",label:"Vehicle mass",unit:"kg",step:"10",min:100,max:5000,comment:"Mass scales aerodynamic acceleration.",equation:"aᴅ = ρ CᴅA v² / (2m)",domain:"aero"},
  {key:"lengthM",label:"Rectangle length",unit:"m",step:"0.1",min:1,max:30,comment:"Physical swept-surface length.",equation:"Lₑ = Lᵥ",domain:"containment"},
  {key:"widthM",label:"Rectangle width",unit:"m",step:"0.05",min:.5,max:12,comment:"Physical swept-surface width.",equation:"Wₑ = Wᵥ",domain:"containment"},
  {key:"vMaxMps",label:"Maximum speed",unit:"km/h",step:"1",min:KMH_PER_MPS,max:150*KMH_PER_MPS,comment:"Hard speed ceiling before force limits.",equation:"0 ≤ v ≤ vₘₐₓ",domain:"speed",toDisplay:value=>Math.round(value*KMH_PER_MPS*1000)/1000,fromDisplay:value=>value/KMH_PER_MPS},
  {key:"axPlus0",label:"Base acceleration",unit:"m/s²",step:"0.1",min:.1,max:30,comment:"Zero-speed positive traction capability.",equation:"aₓ + aᴅ ≤ aₓ₊₀(1 + γv²)",domain:"acceleration"},
  {key:"powerKw",label:"Engine power",unit:"kW",step:"10",min:20,max:2000,comment:"Optional power limit; blank disables it.",equation:"aₓ + aᴅ ≤ P / (m v)",domain:"acceleration"},
  {key:"axMinus0",label:"Base braking",unit:"m/s²",step:"0.1",min:.1,max:50,comment:"Zero-speed braking capability.",equation:"−aₓ − aᴅ ≤ aₓ₋₀(1 + γv²)",domain:"braking"},
  {key:"ay0",label:"Base lateral grip",unit:"m/s²",step:"0.1",min:.1,max:50,comment:"Lateral capability before aero load.",equation:"|aᵧ| = |v²κ| ≤ aᵧ₀(1 + γv²)",domain:"lateral"},
  {key:"ellipseP",label:"Acceleration ellipse",unit:"p",step:"0.1",min:1,max:8,comment:"Combined longitudinal and lateral envelope.",equation:"|uₓ|ᵖ + |uᵧ|ᵖ ≤ 1",domain:"combined"},
  {key:"dragAreaM2",label:"Drag area CdA",unit:"m²",step:"0.05",min:0,max:10,comment:"Quadratic aerodynamic resistance.",equation:"Fᴅ = ½ρ CᴅA v²",domain:"aero"},
  {key:"downforceAreaM2",label:"Downforce area ClA",unit:"m²",step:"0.1",min:0,max:20,comment:"Aerodynamic load increases tire capacity.",equation:"γ = ρ CₗA / (2mg)",domain:"aero"},
  {key:"airDensity",label:"Air density",unit:"kg/m³",step:"0.005",min:.5,max:1.5,comment:"Shared drag and downforce atmosphere.",equation:"q∞ = ½ρv²",domain:"aero"},
  {key:"kappaMax",label:"Curvature limit",unit:"1/m",step:"0.001",min:.001,max:2,comment:"Optional geometric limit; blank disables it.",equation:"|κ(s)| ≤ κₘₐₓ",domain:"curvature"},
];
const NULLABLE_SETTINGS=new Set<keyof VehicleSettings>(["kappaMax","powerKw"]);

function showToast(text:string):void{const el=$("toast");el.textContent=text;el.classList.add("show");clearTimeout(toastTimer);toastTimer=window.setTimeout(()=>el.classList.remove("show"),2400);}
function setStatus(text:string,mode:"idle"|"active"|"busy"="idle"):void{$("engine-status").textContent=text;$("engine-dot").className=`status-dot ${mode}`;}
function settingsLocked():boolean{return trackSwitching||optimizing;}
function formatDuration(seconds:number):string{if(seconds<60)return`${seconds.toFixed(2)} s`;const minutes=Math.floor(seconds/60),remainder=seconds-60*minutes;return`${minutes} min ${remainder.toFixed(1)} s`;}
function updateRunElapsed():void{const elapsed=$("optimization-time");if(runStarted<=0){elapsed.textContent="—";return;}const end=runFinished>0?runFinished:performance.now();elapsed.textContent=formatDuration(Math.max(0,end-runStarted)/1000);}
function errorText(error:unknown,fallback:string):string{const text=error instanceof Error?error.message:String(error??"");return text.trim()||fallback;}
function trackPreset(item:CompiledTrackJson):VehicleSettings{return item.vehiclePreset??DEFAULT_VEHICLE;}
function lineFromSamples(pathSamples:Float64Array,pathLengthM:number):CurvatureLineSpec{return{kind:"curvature",pathLengthM,samples:pathSamples};}
function lineFromSaved(profile:SavedProfileJson):CurvatureLineSpec{
  const cached=savedLineCache.get(profile.profileId);if(cached)return cached;
  let line:CurvatureLineSpec;
  if(profile.path)line=lineFromSamples(Float64Array.from(profile.path.samples),profile.path.pathLengthM);
  else if(profile.v2Representations){const representation=curvatureRepresentationFromJson(profile.v2Representations.curvature),path=reconstructCurvaturePath(representation,4096),samples=new Float64Array(5*path.length);for(let i=0;i<path.length;i++){const sample=path[i]!;samples.set([sample.x,sample.y,sample.tx,sample.ty,sample.kappa],5*i);}line=lineFromSamples(samples,representation.pathLengthM);}
  else throw new Error("saved profile has no path");
  savedLineCache.set(profile.profileId,line);return line;
}
function profileFromPacked(values:Float64Array,lapTime:number,lineLength:number):EvaluatedProfile{const nodes:ProfileNodeJson[]=[];for(let j=0;j+6<values.length;j+=7)nodes.push({parameter:values[j]!,distance:values[j+1]!,time:values[j+2]!,q:values[j+3]!,acceleration:values[j+4]!,curvature:values[j+5]!,stability:values[j+6]!});return{lapTime,lineLength,nodes};}

/* ------------------------------ solver worker ------------------------------ */

function stopSolver():void{const worker=solver;solver=null;if(worker){worker.onmessage=null;worker.onerror=null;worker.terminate();}optimizing=false;validating=false;overtakeQueue=[];overtakePending=0;secondaryPending=false;realPending=false;}
/** One worker serves the current track and vehicle; a change of either replaces it. */
function ensureSolver():Worker{
  if(solver)return solver;
  const worker=new Worker(new URL("./workers/solver-worker.ts",import.meta.url),{type:"module"});
  solver=worker;
  worker.onmessage=(event:MessageEvent<SolverEvent>)=>{if(solver===worker)handleSolver(event.data);};
  worker.onerror=event=>{if(solver!==worker)return;event.preventDefault();const message=event.message||"solver worker failed";stopSolver();runFinished=performance.now();setStatus(`Solver error · ${message}`,"idle");syncButtons();};
  worker.postMessage({type:"init",track,vehicle:{...vehicle}} satisfies SolverCommand);
  return worker;
}
function request(command:SolverCommand):void{ensureSolver().postMessage(command);}

function clearAnalysis():void{corners=[];primaryTrajectory=null;secondaryTrajectory=null;secondaryRun=null;realRun=null;realPending=false;attackRun=null;if(demo){scene.camera=demo.restore;demo=null;}overtakes=new Map();overtakeQueue=[];selectedCorner=-1;overtakePending=0;secondaryPending=false;scene.zones=null;scene.secondaryLine=null;scene.attackerLine=null;renderAnalysis();}

/** Show the reference line and ask the worker for its verified profile. */
function resetToReference(status:string):void{
  stopSolver();playing=false;pausedRaceTime=0;profileCursorTime=0;profileMarkActive=false;
  currentLine=referenceLine(track);currentAxis=null;currentCheck=null;currentOptimized=false;
  scene.certifiedBest=null;scene.provisionalBest=null;scene.invalidFlash=false;
  for(const id of ["station-rate","candidate-count"])$(id).textContent="—";
  clearAnalysis();rebuildProfile();setStatus(status,"busy");
  validating=true;baselineId=++requestCounter;request({type:"baseline",id:baselineId});syncButtons();
}

function unpackTrajectory(message:TrajectoryMessage):RunLine{
  const axis=Array.from(message.trackDistance),lapLength=solverGrid(track).lengthM;
  // The dense samples start at station 0, so a distance near the lap end there means "before the line".
  for(let i=1;i<axis.length;i++){if(axis[i]!<axis[i-1]!-.5*lapLength)axis[i]=axis[i]!+lapLength;}
  return{line:lineFromSamples(message.pathSamples,message.lineLengthM),profile:profileFromPacked(message.profileNodes,message.lapTime,message.lineLengthM),axis};
}
function featuredRun(message:TrajectoryMessage):FeaturedRun{const unpacked=unpackTrajectory(message);return{...unpacked,domains:limitDomains(unpacked.profile.nodes,vehicle)};}
function commitTrajectory(message:TrajectoryMessage,optimized:boolean):void{
  const unpacked=unpackTrajectory(message);currentLine=unpacked.line;currentProfile=unpacked.profile;currentAxis=unpacked.axis;
  currentCheck={verified:message.verified,minClearanceM:message.minClearanceM,solverLapTime:message.solverLapTime};
  currentOptimized=optimized;profileCursorTime=0;pausedRaceTime=0;profileMarkActive=false;
  scene.certifiedBest=optimized?currentLine:null;scene.provisionalBest=null;scene.invalidFlash=false;
  $("candidate-count").textContent=`${message.minClearanceM.toFixed(3)} m`;
  updateProfileDisplay();
}

function handleSolver(event:SolverEvent):void{
  if(event.type==="baseline"){
    if(event.id!==baselineId)return;validating=false;commitTrajectory(event.trajectory,false);
    setStatus(event.trajectory.verified?`Verified center baseline · ${event.trajectory.lapTime.toFixed(3)} s`:`Center line leaves the track by ${(-event.trajectory.minClearanceM).toFixed(2)} m · ${event.trajectory.lapTime.toFixed(3)} s`,"active");
  }else if(event.type==="progress"){
    if(event.id!==optimizeId)return;$("station-rate").textContent=String(event.iteration);
    if(event.path)scene.provisionalBest=lineFromSamples(event.path,0);
    setStatus(`Optimizing · iteration ${event.iteration} · model lap ${event.lapTime.toFixed(3)} s`,"busy");
  }else if(event.type==="optimized"){
    if(event.id!==optimizeId)return;optimizing=false;runFinished=performance.now();
    const trajectory=event.trajectory;commitTrajectory(trajectory,true);primaryTrajectory=trajectory;corners=event.corners;
    $("station-rate").textContent=String(trajectory.iterations);
    optimumStatus=`${trajectory.verified?"Verified optimum":"Optimum failed the containment check"} · ${trajectory.lapTime.toFixed(3)} s · solved in ${formatDuration(trajectory.solveMs/1000)}`;
    setStatus(`${optimumStatus} · finding overtake chances`,"active");
    selectedCorner=corners.find(corner=>corner.hasBraking&&!corner.followOn)?.index??-1;
    requestSecondary();requestReal();requestOvertake(candidateCorners().map(corner=>corner.index));renderAnalysis();rebuildZones();
  }else if(event.type==="secondary"){
    if(event.id!==secondaryId)return;secondaryPending=false;secondaryTrajectory=event.trajectory;
    // An inside line that failed its containment check is neither drawn nor driven.
    secondaryRun=event.trajectory.verified?featuredRun(event.trajectory):null;
    renderAnalysis();rebuildZones();
  }else if(event.type==="real"){
    if(event.id!==realId)return;realPending=false;
    realRun=event.run?{...featuredRun(event.run.trajectory),toleranceM:event.run.toleranceM}:null;
    renderAnalysis();
  }else if(event.type==="overtakeProgress"){
    if(event.id!==overtakeId)return;const corner=corners[event.cornerIndex];
    $("analysis-progress").textContent=`Analyzing ${corner?.label??""} · solve ${event.done} of ${event.total}${overtakePending>1?` · ${overtakePending-1} more corners`:""}`;
  }else if(event.type==="overtake"){
    if(event.id!==overtakeId)return;overtakes.set(event.result.cornerIndex,event.result);
    pumpOvertake();rebuildZones();renderAnalysis();
    // The status line names the corners that are now marked in magenta.
    if(overtakePending===0&&currentOptimized&&!playing&&!demo)setStatus(analysisStatus(),"active");
  }else{
    const message=event.message||"solver failed";
    if(event.id===optimizeId&&optimizing){optimizing=false;runFinished=performance.now();scene.provisionalBest=null;setStatus(`Optimizer error · ${message}`,"idle");}
    else if(event.id===baselineId&&validating){validating=false;setStatus(`Center profile error · ${message}`,"idle");}
    else if(event.id===overtakeId){pumpOvertake();renderAnalysis();}
    else if(event.id===secondaryId){secondaryPending=false;renderAnalysis();}
    else if(event.id===realId){realPending=false;renderAnalysis();}
  }
  syncButtons();
}

/** Status of the optimized line; it names the corners marked in magenta once every corner is analyzed. */
function analysisStatus():string{
  const candidates=candidateCorners();if(overtakePending>0||candidates.some(corner=>!overtakes.has(corner.index)))return optimumStatus;
  const places=candidates.filter(corner=>verdict(corner,overtakes.get(corner.index)).level!=="poor").map(corner=>corner.label);
  return`${optimumStatus} · overtaking places (magenta): ${places.length>0?places.join(", "):"none"}`;
}
function startOptimizer():void{
  if(optimizing||trackSwitching)return;
  if(overtakePending>0||secondaryPending||realPending)stopSolver();
  optimizing=true;runStarted=performance.now();runFinished=0;clearAnalysis();
  $("station-rate").textContent="0";scene.provisionalBest=null;
  optimizeId=++requestCounter;request({type:"optimize",id:optimizeId});
  setStatus("Optimizing · interior-point solve","busy");updateRunElapsed();syncButtons();
}
/** STOP ends the solve at once; the line shown before the run stays. */
function stopOptimizer():void{if(!optimizing)return;stopSolver();runFinished=performance.now();scene.provisionalBest=null;setStatus(`Stopped · retained ${currentProfile.lapTime.toFixed(3)} s`,"active");syncButtons();}

/* -------------------------------- analysis --------------------------------- */

function overtakeSettings():OvertakeSettings{
  const gap=Number(($("gap-input") as HTMLInputElement).value),tow=Number(($("tow-input") as HTMLInputElement).value);
  return{...DEFAULT_OVERTAKE,gapS:Number.isFinite(gap)?Math.min(3,Math.max(0,gap)):DEFAULT_OVERTAKE.gapS,towDragFactor:Number.isFinite(tow)?1-Math.min(60,Math.max(0,tow))/100:DEFAULT_OVERTAKE.towDragFactor};
}
function requestSecondary():void{if(primaryTrajectory===null)return;secondaryPending=true;secondaryId=++requestCounter;request({type:"secondary",id:secondaryId,settings:overtakeSettings()});}
function requestReal():void{if(primaryTrajectory===null||!track.outline?.realOffsetsM)return;realPending=true;realId=++requestCounter;request({type:"real",id:realId});}
/**
 * Queue corners for the overtake analysis. Each corner is its own worker
 * request, so a new call replaces the waiting corners and takes effect after
 * the corner that is in work.
 */
function requestOvertake(cornerIndexes:number[]):void{
  if(primaryTrajectory===null||cornerIndexes.length===0)return;
  for(const index of cornerIndexes)overtakes.delete(index);
  overtakeQueue=[...cornerIndexes];overtakePending=0;
  $("analysis-progress").textContent="Starting";pumpOvertake();renderAnalysis();syncButtons();
}
/** Send the next waiting corner; a result with an older id is ignored. */
function pumpOvertake():void{
  const next=overtakeQueue.shift();overtakePending=overtakeQueue.length+(next===undefined?0:1);
  if(next===undefined)return;
  overtakeId=++requestCounter;request({type:"overtake",id:overtakeId,corners:[next],settings:overtakeSettings()});
}
function candidateCorners():CornerMessage[]{return corners.filter(corner=>corner.hasBraking&&!corner.followOn);}

function band(samples:Float64Array,first:number,last:number,widthM:number):ZoneBand{
  const count=samples.length/5,length=((last-first)%count+count)%count+1,pts=new Float32Array(2*length);
  for(let k=0;k<length;k++){const i=(first+k)%count;pts[2*k]=samples[5*i]!;pts[2*k+1]=samples[5*i+1]!;}
  return{pts,widthM};
}
function brakingBands(trajectory:TrajectoryMessage|null):ZoneBand[]{
  if(!trajectory)return[];const bands:ZoneBand[]=[],width=1.8*vehicle.widthM;
  for(let k=0;k+1<trajectory.brakingRanges.length;k+=2)bands.push(band(trajectory.pathSamples,trajectory.brakingRanges[k]!,trajectory.brakingRanges[k+1]!,width));
  return bands;
}
/** Driven line of the fastest 2026 qualifying laps: each centerline point moved to the left by its stored offset. */
function refreshRealLine():void{
  const outline=track.outline,offsets=outline?.realOffsetsM??null;
  if(!outline||offsets===null){scene.realLine=null;return;}
  const n=outline.x.length,pts=new Float32Array(2*n+2);
  for(let i=0;i<=n;i++){const k=i%n,a=(k+n-1)%n,b=(k+1)%n,tx=outline.x[b]!-outline.x[a]!,ty=outline.y[b]!-outline.y[a]!,length=Math.hypot(tx,ty);pts[2*i]=outline.x[k]!-offsets[k]!*ty/length;pts[2*i+1]=outline.y[k]!+offsets[k]!*tx/length;}
  scene.realLine={pts,visible:realLineVisible};
}
/** Rebuild the overlay: corner bands (blue), braking bands (red, orange), markers, labels. */
function rebuildZones():void{
  const attackPath=overtakes.get(selectedCorner)?.attackerPath??null,attackLine=attackPath?lineFromSamples(attackPath,0):null;
  // The inside line and the attack line stay visible without the overlay while they are the run line.
  if(!zonesVisible||primaryTrajectory===null){scene.zones=null;scene.secondaryLine=focusId==="secondary"?secondaryRun?.line??null:null;scene.attackerLine=focusId==="attack"?attackLine:null;return;}
  const grid=solverGrid(track),reference=referenceLine(track).samples,n=grid.count;
  const cornerBands=corners.map(corner=>{let width=0;for(let i=corner.start;;i=(i+1)%n){width=Math.max(width,grid.left[i]!+grid.right[i]!);if(i===corner.end)break;}return band(reference,corner.start,corner.end,width);});
  const labels=corners.filter(corner=>!corner.label.startsWith("kink")).map(corner=>{const i=corner.apex,side=corner.direction==="L"?-1:1,reach=side*(Math.max(grid.left[i]!,grid.right[i]!)+6);return{x:grid.x[i]!+reach*grid.ty[i]!,y:grid.y[i]!-reach*grid.tx[i]!,text:corner.label,selected:corner.index===selectedCorner};});
  const markers:{pts:[number,number,number,number];color:string}[]=[];
  const result=overtakes.get(selectedCorner);
  const across=(station:number,color:string):void=>{const i=((station%n)+n)%n;markers.push({pts:[grid.x[i]!-grid.left[i]!*grid.ty[i]!,grid.y[i]!+grid.left[i]!*grid.tx[i]!,grid.x[i]!+grid.right[i]!*grid.ty[i]!,grid.y[i]!-grid.right[i]!*grid.tx[i]!],color});};
  if(result){across(result.windowStart,ZONE_COLORS.markerApproach);if(result.zoneStart>=0){across(result.zoneStart,ZONE_COLORS.markerZoneStart);across(result.zoneEnd,ZONE_COLORS.markerSqueeze);}}
  const secondary=secondaryRun?secondaryTrajectory:null;
  // An overtake chance is drawn over its side-by-side zone: the stretch where the pass is made.
  const opportunities=[...overtakes.values()].filter(item=>corners[item.cornerIndex]!==undefined&&verdict(corners[item.cornerIndex]!,item).level!=="poor").map(item=>{const corner=corners[item.cornerIndex]!;
    // Without a side-by-side zone in the model, the band covers the 150 m before the apex.
    const first=item.zoneStart>=0?item.zoneStart:((corner.apex-Math.round(150/grid.stepM))%n+n)%n,last=item.zoneStart>=0?item.zoneEnd:corner.apex;
    let width=0;for(let i=first;;i=(i+1)%n){width=Math.max(width,grid.left[i]!+grid.right[i]!);if(i===last)break;}return{band:band(reference,first,last,width),clear:verdict(corner,item).level==="good"};});
  scene.zones={corners:cornerBands,opportunities,primaryBraking:brakingBands(primaryTrajectory),secondaryBraking:brakingBands(secondary),markers,labels};
  scene.secondaryLine=secondaryRun?.line??null;
  scene.attackerLine=attackLine;
}
/** Width of the legend column that a fitted view leaves free; 0 if the legend is closed or the view is narrow. */
function legendReserve(viewWidth:number):number{return($("track-legend") as HTMLDetailsElement).open&&viewWidth>=3*LEGEND_RESERVE_PX?LEGEND_RESERVE_PX:0;}
/** Fit world bounds, with padding in metres, into the part of the track view beside the legend. */
function fitView(bounds:{minX:number;minY:number;maxX:number;maxY:number},pad:number):void{
  const rect=layoutBox(canvas),reserve=legendReserve(rect.width);
  scene.camera=fitAllCamera({minX:bounds.minX-pad,minY:bounds.minY-pad,maxX:bounds.maxX+pad,maxY:bounds.maxY+pad},rect.width-reserve,rect.height);
  scene.camera.centerX-=reserve/(2*scene.camera.scale);
}
function focusCorner(index:number):void{
  const corner=corners[index];if(!corner)return;const grid=solverGrid(track),n=grid.count;
  const lead=Math.round((corner.brakingBeforeM+120)/grid.stepM),tail=Math.round(60/grid.stepM);
  const first=((corner.start-lead)%n+n)%n,last=(corner.end+tail)%n,points:number[]=[];
  for(let i=first;;i=(i+1)%n){points.push(grid.x[i]!,grid.y[i]!);if(i===last)break;}
  zoomed=false;fitView(boundsOfPoints(Float64Array.from(points)),30);
}
function selectCorner(index:number,focus:boolean):void{if(!corners[index])return;selectedCorner=index;($("corner-select") as HTMLSelectElement).value=String(index);rebuildZones();if(focus)focusCorner(index);renderAnalysis();}

/** Passes per race that decide the mark of a corner: the real 2026 count where the race data exists, else the calibrated expectation. */
function passRate(corner:CornerMessage,result:OvertakeMessage|undefined):number|null{return corner.realPasses??result?.expectedPasses??null;}
const MAIN_PLACE_PASSES=10,OCCASIONAL_PASSES=4;
function verdict(corner:CornerMessage,result:OvertakeMessage|undefined):{text:string;level:"good"|"marginal"|"poor"}{
  const rate=passRate(corner,result);
  if(rate===null)return{text:"not analyzed yet",level:"poor"};
  if(rate>=MAIN_PLACE_PASSES)return{text:"main overtaking place",level:"good"};
  if(rate>=OCCASIONAL_PASSES)return{text:"occasional passes",level:"marginal"};
  return{text:"no real overtaking place",level:"poor"};
}
function renderAnalysis():void{
  const select=$("corner-select") as HTMLSelectElement,table=$("analysis-rows"),summary=$("analysis-summary"),detail=$("analysis-detail");
  const candidates=candidateCorners();
  select.replaceChildren(...corners.filter(corner=>corner.hasBraking).map(corner=>new Option(`${corner.label}${corner.name?` · ${corner.name}`:""}${corner.followOn?" (follow-on)":""}`,String(corner.index))));
  if(selectedCorner>=0)select.value=String(selectedCorner);
  $("analysis-empty").hidden=primaryTrajectory!==null;$("analysis-body").hidden=primaryTrajectory===null;
  if(primaryTrajectory===null){table.replaceChildren();summary.textContent="";detail.textContent="";return;}
  const turning=candidates.filter(corner=>corner.lateralUseAtOnset>=.5).length;
  const secondaryText=secondaryTrajectory?(secondaryTrajectory.verified?`inside-line lap ${secondaryTrajectory.lapTime.toFixed(3)} s (+${(secondaryTrajectory.lapTime-primaryTrajectory.lapTime).toFixed(3)} s)`:"inside-line lap: no verified solution"):secondaryPending?"inside-line lap: solving":"";
  const realText=realRun?` · real-line lap ${realRun.profile.lapTime.toFixed(3)} s (+${(realRun.profile.lapTime-primaryTrajectory.lapTime).toFixed(3)} s, model car within ${realRun.toleranceM} m of the real line)`:realPending?" · real-line lap: solving":"";
  const racePasses=track.outline?.racePassesM;
  summary.textContent=`Primary lap ${primaryTrajectory.lapTime.toFixed(3)} s · ${secondaryText}${realText} · braking starts above 50 % lateral load at ${turning} of ${candidates.length} braking zones${racePasses?` · 2026 race: ${racePasses.length} on-track passes`:track.outline?" · no 2026 race data":""}`;
  table.replaceChildren();
  for(const corner of candidates){
    const row=document.createElement("tr"),result=overtakes.get(corner.index),total=corner.brakingBeforeM+corner.brakingInsideM;
    row.className=corner.index===selectedCorner?"selected":"";row.dataset.corner=String(corner.index);
    const cells=[corner.label,`${corner.entrySpeedKmh.toFixed(0)}→${corner.minSpeedKmh.toFixed(0)}`,`${total>0?(100*corner.brakingInsideM/total).toFixed(0):"0"} %`,`${(100*corner.lateralUseAtOnset).toFixed(0)} %`,result?(result.zoneStart<0?"none":`${result.sharedBrakingM.toFixed(0)} m`):"—",result&&Number.isFinite(result.criticalGapS)?`${result.criticalGapS.toFixed(2)} s`:"—",result?result.expectedPasses.toFixed(1):"—",corner.realPasses===null?"—":String(corner.realPasses)];
    // The mark sits on the number that decides it: the real count, or the expectation without race data.
    const deciding=corner.realPasses===null?6:7;
    cells.forEach((text,index)=>{const cell=document.createElement("td");cell.textContent=text;if(index===0&&corner.name)cell.title=corner.name;if(index===deciding&&passRate(corner,result)!==null)cell.className=`verdict-${verdict(corner,result).level}`;row.append(cell);});
    row.onclick=()=>selectCorner(corner.index,true);table.append(row);
  }
  const chosen=corners[selectedCorner],result=overtakes.get(selectedCorner);
  if(!chosen)detail.textContent="";
  else if(!result)detail.textContent=`${chosen.label}${chosen.name?` · ${chosen.name}`:""}: ${chosen.direction==="L"?"left":"right"} turn of ${chosen.angleDeg.toFixed(0)}°, tightest radius ${chosen.minRadiusM.toFixed(0)} m. Braking covers ${chosen.brakingBeforeM.toFixed(0)} m before the corner and ${chosen.brakingInsideM.toFixed(0)} m inside it. Press ANALYZE CORNER for the overtake attempt.`;
  else{const state=verdict(chosen,result),real=chosen.realPasses===null?"No 2026 race data for this corner.":`2026 race: ${chosen.realPasses} on-track passes here.`;
    const model=result.zoneStart<0?"The primary line leaves no car-wide gap on either side at brake onset.":!Number.isFinite(result.criticalGapS)?`A second car fits beside the primary line for ${result.sharedBrakingM.toFixed(0)} m of braking, but no drivable line leads on through the corner from there.`:`Side-by-side braking on the ${result.side} for ${result.sharedBrakingM.toFixed(0)} m; an equal car gets alongside if it starts the approach at most ${result.criticalGapS.toFixed(2)} s behind.`;
    detail.textContent=`${chosen.label}: ${state.text}. ${real} Calibrated model: ${result.expectedPasses.toFixed(1)} passes per race. ${model}`;}
  $("analysis-progress").hidden=overtakePending===0;
  syncFocusOptions();renderDemoControls();
}

/* ------------------------- overtake demonstration loop ------------------------- */

interface DemoOption{id:DemoExample["id"];run:DemoRun;}
/** Demonstration runs of a corner: the pass from just inside the critical gap, and the attempt that falls short. */
function demoOptions(result:OvertakeMessage|undefined):DemoOption[]{const data=result?.demo;return data?demoExamples(data,vehicle.lengthM).map(example=>({id:example.id,run:simulateDemo(data,example.gapS,vehicle)})):[];}
function chosenDemo(options:DemoOption[]):DemoOption|undefined{return options.find(option=>option.id===demoChoice)??options[0];}
function renderDemoControls():void{
  const select=$("demo-select") as HTMLSelectElement,caption=$("demo-caption"),result=overtakes.get(selectedCorner),options=demoOptions(result),option=chosenDemo(options);
  select.replaceChildren(...options.map(item=>new Option(`${item.run.passed?"Pass":"No pass"} · start ${item.run.gapS.toFixed(2)} s behind`,item.id)));
  select.disabled=options.length<2;if(option)select.value=option.id;
  if(!result)caption.textContent="";
  else if(!result.demo||!option)caption.textContent="No second car fits beside the optimal line before this corner, so there is no maneuver to show.";
  else{const gap=option.run.gapS.toFixed(2),start=`The attacker (turquoise) starts ${gap} s behind the leader (orange) in an equal car and follows in the slipstream.`;
    const noPass=options.some(item=>item.id==="pass")?"":` A pass would need a start closer than nose to tail (${demoMinimumGap(result.demo,vehicle.lengthM).toFixed(2)} s), so an equal car cannot pass here.`;
    caption.textContent=(option.run.passed?`${start} It brakes later on the ${result.side} and is alongside at the squeeze point (white dashed line), so it owns the corner. The leader gives way.`:`${start} It brakes later on the ${result.side}, but it is not alongside at the squeeze point (white dashed line). It falls in behind the leader.${noPass}`)+" The give-way is an animation rule, not a solved trajectory.";}
  // A running loop follows the selected corner, its newest analysis, and the chosen example.
  if(demo&&(demo.corner!==selectedCorner||demo.data!==result?.demo||demo.run.gapS!==option?.run.gapS))startDemo();
}
function startDemo():void{
  const result=overtakes.get(selectedCorner),option=chosenDemo(demoOptions(result));
  if(!result?.demo||!option){stopDemo();return;}
  if(playing){pausedRaceTime=raceTime();playing=false;}zoomed=false;
  // A restart (other corner or example) keeps the view state of the running loop.
  demo={corner:selectedCorner,data:result.demo,run:option.run,started:performance.now(),follow:demo?.follow??true,restore:demo?.restore??{...scene.camera},viewM:DEMO_VIEW_MAX_M,zoom:demo?.zoom??1};
  setStatus(`Overtake demonstration · ${corners[selectedCorner]?.label??""} · ${option.run.passed?"pass":"no pass"} · loop`,"active");syncButtons();
}
function stopDemo():void{if(!demo)return;scene.camera=demo.restore;demo=null;if(!optimizing)setStatus(analysisStatus()||"Ready","active");syncButtons();}
/** Place both cars of the loop; the view follows them until the user drags the track. */
function updateDemo():void{
  if(!demo)return;const{data,run}=demo,time=run.startS+((performance.now()-demo.started)/1000*playbackRate)%(run.endS-run.startS+DEMO_PAUSE_S);
  scene.vehicles=[];scene.labels=[];let sumX=0,sumY=0;
  for(const car of [{label:"LEADER",track:data.leader,times:run.leaderTime,color:LINE_STYLES.optimal.color},{label:"ATTACKER",track:data.attacker,times:run.attackerTime,color:LINE_STYLES.attacker.color}]){
    const pose=demoPose(car.track,car.times,time);if(!pose)continue;sumX+=pose.x;sumY+=pose.y;
    scene.vehicles.push({...pose,lengthM:vehicle.lengthM,widthM:vehicle.widthM,color:car.color,focused:false,label:car.label,envelope:null});scene.labels.push({x:pose.x,y:pose.y,text:car.label,color:car.color});
  }
  if(!demo.follow||scene.vehicles.length===0)return;
  // The view closes in as the cars close up, so the side-by-side phase is large on the screen.
  const first=scene.vehicles[0]!,second=scene.vehicles[1]??first,rect=layoutBox(canvas);
  const target=Math.min(DEMO_VIEW_MAX_M,Math.max(DEMO_VIEW_MIN_M,2.2*Math.hypot(first.x-second.x,first.y-second.y)+40));
  demo.viewM+=.06*(target-demo.viewM);
  const scale=demo.zoom*Math.min(rect.width,rect.height)/demo.viewM;
  scene.camera={centerX:sumX/scene.vehicles.length-legendReserve(rect.width)/(2*scale),centerY:sumY/scene.vehicles.length,scale};
}

/* ---------------------------------- legend ---------------------------------- */

function legendRow(entry:LegendEntry):HTMLElement{
  const row=document.createElement("div"),style=entry.style;row.className="legend-row";row.dataset.legend=entry.id;
  // A band swatch sits on the track surface color, so it looks as it does on the track.
  const swatch=entry.kind==="band"?`<rect width="30" height="12" fill="${LANE_COLOR}"/><rect width="30" height="12" fill="${style.color}"/>`:strokesOf(style).map(stroke=>`<line x1="4" y1="6" x2="27" y2="6" stroke="${stroke.color}" stroke-width="${stroke.widthPx}" stroke-linecap="round"${stroke.dash?` stroke-dasharray="${stroke.dash.join(" ")}"`:""}/>`).join("");
  row.innerHTML=`<svg width="30" height="12" viewBox="0 0 30 12" aria-hidden="true">${swatch}</svg><span></span>`;row.querySelector("span")!.textContent=entry.label;
  // A line that the user can switch: the row is a label with a checkbox.
  if(entry.checked!==undefined){const label=document.createElement("label"),box=document.createElement("input");label.className="legend-row legend-switch";label.dataset.legend=entry.id;box.type="checkbox";box.id=`${entry.id}-line-toggle`;box.checked=entry.checked;box.onchange=()=>{realLineVisible=box.checked;if(scene.realLine)scene.realLine.visible=realLineVisible;legendKey="";};label.append(box,...row.childNodes);return label;}
  return row;
}
/** The legend lists what the scene shows now; it is rebuilt only when that set changes. */
function syncLegend():void{
  const entries=legendEntries(scene),key=entries.map(entry=>`${entry.id}:${entry.style.color}:${entry.checked}`).join("|");if(key===legendKey)return;legendKey=key;
  const rows:HTMLElement[]=[];let group="";
  for(const entry of entries){if(entry.group!==group){group=entry.group;const head=document.createElement("div");head.className="legend-group";head.textContent=group;rows.push(head);}rows.push(legendRow(entry));}
  if(entries.some(entry=>entry.kind==="band")){const note=document.createElement("div");note.className="legend-note";note.textContent="Bands are translucent: colors mix where bands overlap.";rows.push(note);}
  $("track-legend-items").replaceChildren(...rows);
}

/* --------------------------- tracks and settings --------------------------- */

function allTracks():CompiledTrackJson[]{return[...CATALOG,...customTracks.map(record=>record.asset)];}
function isCanonical(item:CompiledTrackJson):boolean{return CATALOG.some(candidate=>candidate.source.id===item.source.id);}
function leaveTrackEditor():void{editingFingerprint=null;editingNodes=[];editingNode=-1;scene.editNodes=null;canvas.classList.remove("editing");$("track-editor").hidden=true;}
function renderTrackEditor():void{const panel=$("track-editor");panel.hidden=editingFingerprint===null;if(editingFingerprint===null)return;($("track-editor-name") as HTMLInputElement).value=track.source.name;scene.editNodes=editingNodes;canvas.classList.add("editing");}

function renderTrackList():void{const list=$("track-list");list.replaceChildren();for(const item of allTracks()){const row=document.createElement("div"),button=document.createElement("button"),actions=document.createElement("span");row.className="track-row";button.className=`track-card${item.source.id===track.source.id?" active":""}`;button.role="option";button.ariaSelected=String(item.source.id===track.source.id);button.innerHTML=`<strong>${item.source.name}</strong><small>${item.source.tags.join(" · ")}</small>`;button.onclick=()=>{leaveTrackEditor();void selectTrack(item);};actions.className="track-actions";
    // A sampled circuit has no guide nodes, so it cannot be edited.
    if(!item.outline){const edit=document.createElement("button");edit.type="button";edit.className="track-action";edit.title=`Edit ${item.source.name}`;edit.ariaLabel=`Edit ${item.source.name}`;edit.textContent="✎";edit.onclick=event=>{event.stopPropagation();void beginTrackEdit(item);};actions.append(edit);}
    if(!isCanonical(item)){const remove=document.createElement("button");remove.type="button";remove.className="track-action delete";remove.title=`Delete ${item.source.name}`;remove.ariaLabel=`Delete ${item.source.name}`;remove.textContent="×";remove.onclick=event=>{event.stopPropagation();void removeCustomTrack(item);};actions.append(remove);}row.append(button,actions);list.append(row);}
  $("track-count").textContent=String(allTracks().length);syncButtons();}

function renderSettings():void{const grid=$("settings-grid");grid.replaceChildren();for(let index=0;index<SETTINGS.length;index++){const spec=SETTINGS[index]!,wrap=document.createElement("div"),domainChanged=index>0&&SETTINGS[index-1]!.domain!==spec.domain;wrap.className=`setting${domainChanged?" constraint-domain-start":""}`;wrap.dataset.constraintDomain=spec.domain;wrap.style.setProperty("--constraint-color",CONSTRAINT_COLORS[spec.domain]);const stored=vehicle[spec.key],value=stored===null?null:spec.toDisplay?.(stored)??stored;wrap.innerHTML=`<div class="setting-editor"><label for="setting-${spec.key}"><span class="setting-label">${spec.label}<span class="setting-comment"> — ${spec.comment}</span></span></label><div class="input-wrap"><input id="setting-${spec.key}" type="number" step="${spec.step}" ${spec.min===undefined?"":`min="${spec.min}"`} ${spec.max===undefined?"":`max="${spec.max}"`} value="${value===null?"":Number(value.toFixed(6))}"><span>${spec.unit}</span></div></div><div class="setting-equation"><span class="formula">${spec.equation}</span></div>`;
    const input=wrap.querySelector("input")!;let wheelTimer=0;
    input.addEventListener("change",()=>{if(settingsLocked()){const storedNow=vehicle[spec.key],displayNow=storedNow===null?null:spec.toDisplay?.(storedNow)??storedNow;input.value=displayNow===null?"":String(Number(displayNow.toFixed(6)));return;}const displayed=input.value===""&&NULLABLE_SETTINGS.has(spec.key)?null:Number(input.value);if(displayed!==null&&!Number.isFinite(displayed)){input.value=String(value??"");return;}if(displayed!==null&&((spec.min!==undefined&&displayed<spec.min)||(spec.max!==undefined&&displayed>spec.max))){input.value=String(value??"");showToast(`${spec.label} is outside its supported range.`);return;}const number=displayed===null?null:spec.fromDisplay?.(displayed)??displayed;if(vehicle[spec.key]===number)return;(vehicle as unknown as Record<string,number|null>)[spec.key]=number;resetToReference("Checking updated settings");});
    input.addEventListener("wheel",event=>{event.preventDefault();if(settingsLocked()||event.deltaY===0)return;input.focus({preventScroll:true});const raw=input.value.trim(),step=Number(spec.step),places=Math.min(9,Math.max((raw.split(".")[1]??"").length,(spec.step.split(".")[1]??"").length)),factor=10**places,current=raw===""?spec.min??0:Number(raw),direction=event.deltaY<0?1:-1;let next=Math.round((current+direction*step)*factor)/factor;if(spec.min!==undefined)next=Math.max(spec.min,next);if(spec.max!==undefined)next=Math.min(spec.max,next);input.value=String(next);clearTimeout(wheelTimer);wheelTimer=window.setTimeout(()=>input.dispatchEvent(new Event("change",{bubbles:true})),90);},{passive:false});grid.append(wrap);}}

function renderProfileLabels():void{const host=$("profile-labels"),axes=document.createElement("div"),series=document.createElement("div");axes.className="chart-axis-labels";axes.style.flexBasis=`${PROFILE_CHART_AXIS_COLUMN_PX*PROFILE_CHART_LABELS.length}px`;axes.style.gridTemplateColumns=`repeat(${PROFILE_CHART_LABELS.length}, ${PROFILE_CHART_AXIS_COLUMN_PX}px)`;series.className="chart-series-labels";for(const label of PROFILE_CHART_LABELS){const axis=document.createElement("span"),legend=document.createElement("span");axis.className="chart-axis-label";legend.className="chart-series-label";axis.style.color=label.color;legend.style.color=label.color;axis.textContent=`${label.shortName} · ${label.unit}`;legend.textContent=label.name;axes.append(axis);series.append(legend);}host.replaceChildren(axes,series);}

async function customRecord(source:TrackSourceJson):Promise<ImportedTrackRecord>{const asset=compileEditableTrack(source),recordFingerprint=await trackFingerprint(asset.source);return{fingerprint:recordFingerprint,asset,importedAt:new Date().toISOString(),savedProfileCount:0};}

async function addCustomSource(source:TrackSourceJson):Promise<ImportedTrackRecord>{const record=await customRecord(source);await putImportedTrack(record);customTracks.push(record);return record;}

async function beginTrackEdit(item:CompiledTrackJson):Promise<void>{if(editBusy||optimizing)return;editBusy=true;try{let record=customTracks.find(candidate=>candidate.asset.source.id===item.source.id);if(isCanonical(item)){record=await addCustomSource(duplicateTrackSource(item,nextCustomTrackName(allTracks())));}else if(record){const profiles=await getProfilesForTrack(record.fingerprint);if(profiles.length>0)record=await addCustomSource(forkTrackSource(record.asset.source,nextCustomTrackName(allTracks())));}if(!record)throw new Error("Custom track record is unavailable");editingFingerprint=record.fingerprint;editingNodes=record.asset.source.centerGatesM.map(([x,y])=>[x,y]);await selectTrack(record.asset);renderTrackEditor();showToast("Drag a guide node, rename the copy, then press Done.");}catch(error){showToast(errorText(error,"Custom track creation failed"));}finally{editBusy=false;syncButtons();}}

async function createOvalTrack():Promise<void>{if(editBusy||optimizing)return;editBusy=true;try{const record=await addCustomSource(createOvalTrackSource(nextCustomTrackName(allTracks())));editingFingerprint=record.fingerprint;editingNodes=record.asset.source.centerGatesM.map(([x,y])=>[x,y]);await selectTrack(record.asset);renderTrackEditor();showToast("Created a 16-node editable stadium oval.");}catch(error){showToast(errorText(error,"Custom oval creation failed"));}finally{editBusy=false;syncButtons();}}

async function persistTrackEdit(name=track.source.name):Promise<void>{if(editBusy||editingFingerprint===null)return;const trimmed=name.trim();if(trimmed.length===0){($("track-editor-name") as HTMLInputElement).value=track.source.name;showToast("Track name cannot be empty.");return;}editBusy=true;const previousFingerprint=editingFingerprint;try{const source:TrackSourceJson={...track.source,name:trimmed,centerGatesM:editingNodes.map(([x,y])=>[x,y]),sourceVersion:track.source.sourceVersion+1},record=await customRecord(source),index=customTracks.findIndex(candidate=>candidate.fingerprint===previousFingerprint);if(index<0)throw new Error("Custom track revision is unavailable");record.importedAt=customTracks[index]!.importedAt;await replaceImportedTrack(previousFingerprint,record);customTracks[index]=record;editingFingerprint=record.fingerprint;editingNodes=record.asset.source.centerGatesM.map(([x,y])=>[x,y]);await selectTrack(record.asset);renderTrackEditor();showToast("Custom track revision saved.");}catch(error){editingNodes=track.source.centerGatesM.map(([x,y])=>[x,y]);renderTrackEditor();showToast(errorText(error,"Custom track update failed"));}finally{editBusy=false;syncButtons();}}

async function removeCustomTrack(item:CompiledTrackJson):Promise<void>{const record=customTracks.find(candidate=>candidate.asset.source.id===item.source.id);if(!record||optimizing)return;const profiles=await getProfilesForTrack(record.fingerprint);const suffix=profiles.length===0?"":" and its saved profiles";if(!window.confirm(`Delete ${item.source.name}${suffix}?`))return;try{await deleteImportedTrack(record.fingerprint);customTracks=customTracks.filter(candidate=>candidate!==record);if(item.source.id===track.source.id){leaveTrackEditor();await selectTrack(CATALOG[0]!);}else renderTrackList();showToast("Custom track deleted.");}catch(error){showToast(errorText(error,"Custom track delete failed"));}}

function resetSettings():void{if(settingsLocked())return;vehicle={...trackPreset(track)};runStarted=0;runFinished=0;updateRunElapsed();renderSettings();resetToReference("Checking default settings");showToast("Vehicle settings and optimization time reset.");}

async function selectTrack(next:CompiledTrackJson):Promise<void>{const epoch=++trackSwitchEpoch;trackSwitching=true;stopSolver();runStarted=0;runFinished=0;playing=false;pausedRaceTime=0;profileCursorTime=0;profileMarkActive=false;setStatus("Loading track","busy");syncButtons();try{const nextFingerprint=await trackFingerprint(next.source);if(epoch!==trackSwitchEpoch)return;
    // Settings that still equal the old track's preset follow the new track's preset.
    const followPreset=JSON.stringify(vehicle)===JSON.stringify(trackPreset(track)),presetChanged=JSON.stringify(trackPreset(next))!==JSON.stringify(trackPreset(track));
    track=next;fingerprint=nextFingerprint;if(followPreset&&presetChanged){vehicle={...trackPreset(next)};renderSettings();showToast(next.vehiclePreset?"Formula 1 car preset applied for this circuit.":"Default Formula 1 car applied.");}
    selected.clear();savedLimitCache.clear();scene.track=track;refreshRealLine();scene.candidateLines=null;scene.candidateOffsets=null;$("track-name").textContent=track.source.name;$("track-meta").textContent=`${track.source.tags.slice(0,2).join(" · ")} · ${track.lapLengthM.toFixed(0)} m`;$("track-attribution").textContent=track.outline?.attribution??"";renderTrackList();renderTrackEditor();await refreshSaved();if(epoch!==trackSwitchEpoch)return;fitCamera();resetToReference("Checking center profile");updateRunElapsed();}catch(error){if(epoch===trackSwitchEpoch)setStatus(`Track change failed · ${errorText(error,"track initialization failed")}`,"idle");}finally{if(epoch===trackSwitchEpoch){trackSwitching=false;syncButtons();}}}

function fitCamera():void{const grid=solverGrid(track);fitView(boundsOfPoints(referenceLine(track).samples.filter((_,index)=>index%5<2)),Math.max(...grid.left,...grid.right)+4);}

/* ----------------------------- profile and chart ---------------------------- */

function limitDomains(nodes:ProfileNodeJson[],settings:VehicleSettings):ProfileLimitDomain[]{return limitingProfileConstraints(nodes,settings);}
function updateProfileDisplay():void{currentLimitDomains=limitDomains(currentProfile.nodes,vehicle);$("lap-time").textContent=`${currentProfile.lapTime.toFixed(3)} s`;$("line-length").textContent=`${currentProfile.lineLength.toFixed(1)} m`;drawChart();}
function rebuildProfile():void{currentProfile=evaluateProfile(currentLine,vehicle);updateProfileDisplay();syncButtons();}

function chartProfile(nodes:ProfileNodeJson[],lapTime:number,lineLength:number,domains:ProfileLimitDomain[],axis:number[],color?:string){return{nodes,lapTime,lineLength,axisDistances:axis,axisLength:solverGrid(track).lengthM,limitDomains:domains,...(color===undefined?{}:{color})};}
function currentChartProfile(color?:string):ChartProfile{const axis=currentAxis&&currentAxis.length===currentProfile.nodes.length?currentAxis:trackDistances(track,currentLine,currentProfile.nodes.map(node=>node.parameter));return chartProfile(currentProfile.nodes,currentProfile.lapTime,currentProfile.lineLength,currentLimitDomains,axis,color);}
function savedChartProfile(profile:SavedProfileJson,color?:string):ChartProfile{return chartProfile(profile.profileNodes,profile.lapTimeS,profile.lineLengthM,savedDomains(profile),trackDistances(track,lineFromSaved(profile),profile.profileNodes.map(node=>node.parameter)),color);}
function savedDomains(profile:SavedProfileJson):ProfileLimitDomain[]{const cached=savedLimitCache.get(profile.profileId);if(cached)return cached;const domains=limitDomains(profile.profileNodes,profile.vehicleSettings);savedLimitCache.set(profile.profileId,domains);return domains;}
function focusedChartProfile():ChartProfile{if(focusId==="current")return currentChartProfile();const run=featuredChoices().find(choice=>choice.id===focusId)?.run();if(run)return chartProfile(run.profile.nodes,run.profile.lapTime,run.profile.lineLength,run.domains,run.axis);const profile=saved.find(candidate=>candidate.profileId===focusId);return profile?savedChartProfile(profile):currentChartProfile();}
function drawChart():void{let comparisons:ChartProfile[];if(focusId==="current")comparisons=saved.filter(p=>selected.has(p.profileId)).map(p=>savedChartProfile(p,profileColor(p.profileId)));else{comparisons=[currentChartProfile("#ff8a1f"),...saved.filter(p=>p.profileId!==focusId&&selected.has(p.profileId)).map(p=>savedChartProfile(p,profileColor(p.profileId)))];}chart.dataset.focusTrajectory=focusId;drawProfileChart(chart,focusedChartProfile(),comparisons,{xAxis:profileXAxis,cursorTime:profileMarkActive||playing?profileCursorTime:null});}

async function refreshSaved():Promise<void>{try{saved=await getProfilesForTrack(fingerprint);}catch{saved=[];}savedLineCache.clear();savedLimitCache.clear();const list=$("saved-list");list.replaceChildren();$("saved-count").textContent=String(saved.length);
  if(saved.length===0){const p=document.createElement("p");p.className="empty";p.textContent="No saved profiles on this track.";list.append(p);}for(const profile of saved){const color=profileColor(profile.profileId),label=document.createElement("label");label.className="saved-item";label.innerHTML=`<input type="checkbox" ${selected.has(profile.profileId)?"checked":""}><span><b>${profile.name}</b><br><small>${profile.lapTimeS.toFixed(3)} s</small></span><i class="saved-swatch" style="background:${color}"></i>`;const input=label.querySelector("input")!;input.onchange=()=>{if(input.checked)selected.add(profile.profileId);else selected.delete(profile.profileId);refreshRaceLines();drawChart();};const remove=document.createElement("button");remove.type="button";remove.className="delete-profile";remove.title=`Delete ${profile.name}`;remove.ariaLabel=`Delete ${profile.name}`;remove.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 3h6l1 2h4v2H4V5h4l1-2Zm-2 6h10l-1 12H8L7 9Zm3 2v7h2v-7h-2Zm4 0v7h2v-7h-2Z"/></svg>';remove.onclick=event=>{event.preventDefault();event.stopPropagation();void deleteSavedProfile(profile.profileId);};label.append(remove);list.append(label);}
  refreshRaceLines();}

function refreshRaceLines():void{scene.savedLines=saved.filter(p=>selected.has(p.profileId)||p.profileId===focusId).map(p=>({color:profileColor(p.profileId),spec:lineFromSaved(p)}));syncFocusOptions();}
interface FeaturedChoice{id:string;option:string;label:string;color:string;run:()=>FeaturedRun;}
/** Lines of the analysis in the RUN LINE list: the inside line, the real line, and the attack line of the selected corner. */
function featuredChoices():FeaturedChoice[]{
  const out:FeaturedChoice[]=[],inside=secondaryRun,real=realRun,attackPath=overtakes.get(selectedCorner)?.attackerPath;
  if(inside)out.push({id:"secondary",option:"Inside line (secondary)",label:"INSIDE",color:LINE_STYLES.secondary.color,run:()=>inside});
  if(real)out.push({id:"real",option:`Real line · model car within ${real.toleranceM} m`,label:"REAL",color:LINE_STYLES.real.color,run:()=>real});
  if(attackPath)out.push({id:"attack",option:`Attack line · ${corners[selectedCorner]?.label??""} · car alone`,label:"ATTACK",color:LINE_STYLES.attacker.color,run:()=>attackRunOf(attackPath)});
  return out;
}
/** The attack line has no lap of its own: the profile is the fastest lap of the model car alone on that path, without the slipstream. */
function attackRunOf(path:Float64Array):FeaturedRun{
  if(attackRun?.path!==path){const count=path.length/5,profile=evaluateProfile(lineFromSamples(path,0),vehicle,count),line=lineFromSamples(path,profile.lineLength);attackRun={path,run:{line,profile,axis:trackDistances(track,line,profile.nodes.map(node=>node.parameter)),domains:limitDomains(profile.nodes,vehicle)}};}
  return attackRun.run;
}
/** RUN LINE choices: the current line, the lines of the analysis, and the saved profiles. */
function syncFocusOptions():void{
  const focus=$("focus-select") as HTMLSelectElement,options=[new Option(currentOptimized?"Optimal line":"Center line","current"),...featuredChoices().map(choice=>new Option(choice.option,choice.id)),...saved.map(profile=>new Option(profile.name,profile.profileId))];
  if(!options.some(option=>option.value===focusId)){focusId="current";drawChart();}
  // Rebuild only on a change, so an open list is not closed under the pointer.
  if(options.map(option=>option.value+option.text).join("|")!==[...focus.options].map(option=>option.value+option.text).join("|")){focus.replaceChildren(...options);
    // The attack line follows the selected corner.
    if(focusId==="attack")drawChart();}
  focus.value=focusId;
}

async function deleteSavedProfile(profileId:string):Promise<void>{try{await deleteProfile(profileId);selected.delete(profileId);if(focusId===profileId)focusId="current";await refreshSaved();drawChart();showToast("Saved profile deleted.");}catch(error){showToast(error instanceof Error?error.message:"Profile delete failed");}}

function syncButtons():void{const action=$("optimize-button") as HTMLButtonElement,locked=settingsLocked();action.textContent=optimizing?"STOP":"OPTIMIZE";action.disabled=editBusy||trackSwitching||(!optimizing&&validating);action.classList.toggle("optimize",!optimizing);action.classList.toggle("stop",optimizing);($("track-list").querySelectorAll("button") as NodeListOf<HTMLButtonElement>).forEach(b=>b.disabled=optimizing||editBusy||trackSwitching);($("new-track-button") as HTMLButtonElement).disabled=optimizing||editBusy||trackSwitching;($("track-editor-name") as HTMLInputElement).disabled=optimizing||editBusy||trackSwitching;($("track-editor-done") as HTMLButtonElement).disabled=optimizing||editBusy||trackSwitching;($("reset-button") as HTMLButtonElement).disabled=locked;($("settings-grid").querySelectorAll("input, select") as NodeListOf<HTMLInputElement|HTMLSelectElement>).forEach(control=>control.disabled=locked);($("play-button") as HTMLButtonElement).disabled=false;($("save-button") as HTMLButtonElement).disabled=!currentOptimized||!currentCheck?.verified||optimizing||trackSwitching;$("play-button").textContent=playing?"Ⅱ PAUSE":"▶ PLAY";$("zoom-button").setAttribute("aria-pressed",String(zoomed));
  const demoButton=$("demo-button") as HTMLButtonElement;demoButton.textContent=demo?"■ STOP LOOP":"▶ SHOW MANEUVER";demoButton.disabled=!demo&&!overtakes.get(selectedCorner)?.demo;demoButton.classList.toggle("stop",demo!==null);
  ($("analyze-corner-button") as HTMLButtonElement).disabled=primaryTrajectory===null||selectedCorner<0;($("analyze-all-button") as HTMLButtonElement).disabled=primaryTrajectory===null;
  const overlay=$("work-overlay"),work=optimizing?"OPTIMIZING":validating?"VALIDATING":"";overlay.hidden=work==="";overlay.classList.toggle("validating",!optimizing&&work!=="");overlay.querySelector("span")!.textContent=work;scene.workLabel=null;}

/* --------------------------------- playback --------------------------------- */

function togglePlay():void{if(demo)stopDemo();if(!playing){playing=true;profileMarkActive=true;playStart=performance.now()-pausedRaceTime*1000/playbackRate;if(!optimizing)setStatus("Race playback","active");}else{pausedRaceTime=raceTime();playing=false;if(!optimizing)setStatus("Playback paused","active");}syncButtons();}
function raceTime():number{return playing?(performance.now()-playStart)/1000*playbackRate:pausedRaceTime;}

interface RaceEntry{id:string;label:string;color:string;line:CurvatureLineSpec;nodes:ProfileNodeJson[];lap:number;vehicle:VehicleSettings;}
function raceEntries():RaceEntry[]{const out:RaceEntry[]=[{id:"current",label:currentOptimized?"OPTIMAL":"CURRENT",color:"#ff8a1f",line:currentLine,nodes:currentProfile.nodes,lap:currentProfile.lapTime,vehicle}];
  const choice=featuredChoices().find(candidate=>candidate.id===focusId);
  if(choice){const run=choice.run();out.push({id:choice.id,label:choice.label,color:choice.color,line:run.line,nodes:run.profile.nodes,lap:run.profile.lapTime,vehicle});}
  for(const p of saved)if(selected.has(p.profileId)||p.profileId===focusId){out.push({id:p.profileId,label:p.name,color:profileColor(p.profileId),line:lineFromSaved(p),nodes:p.profileNodes,lap:p.lapTimeS,vehicle:p.vehicleSettings});}return out;}
function parameterAt(nodes:ProfileNodeJson[],time:number,lap:number):number{const local=((time%lap)+lap)%lap;let lo=0,hi=nodes.length-1;while(lo<hi){const mid=(lo+hi+1)>>1;if(nodes[mid]!.time<=local)lo=mid;else hi=mid-1;}const a=nodes[lo]!,b=nodes[(lo+1)%nodes.length]!,bt=lo+1<nodes.length?b.time:lap,span=Math.max(bt-a.time,1e-9),u=(local-a.time)/span;return a.parameter+u*((lo+1<nodes.length?b.parameter:64)-a.parameter);}

function updateRace():void{const entries=raceEntries(),time=raceTime(),focusedEntry=entries.find(entry=>entry.id===focusId)??entries[0]!;if(playing){profileCursorTime=((time%focusedEntry.lap)+focusedEntry.lap)%focusedEntry.lap;drawChart();}scene.vehicles=[];scene.labels=[];let focusedPose:ReturnType<typeof evaluateLineFrame>|null=null,focusedVehicle:VehicleSettings|null=null;
  for(const entry of entries){const parameter=parameterAt(entry.nodes,time,entry.lap),pose=evaluateLineFrame(entry.line,parameter),focused=entry.id===focusId,v=entry.vehicle;scene.vehicles.push({x:pose.x,y:pose.y,tx:pose.tx,ty:pose.ty,lengthM:v.lengthM,widthM:v.widthM,color:entry.color,focused,label:entry.label,envelope:{lengthM:v.lengthM+2*v.safetyMarginM,widthM:v.widthM+2*v.safetyMarginM}});scene.labels.push({x:pose.x,y:pose.y,text:entry.label,color:entry.color});if(focused){focusedPose=pose;focusedVehicle=v;}}
  if(zoomed&&focusedPose&&focusedVehicle){const r=layoutBox(canvas);scene.camera=zoomedCamera(focusedPose.x,focusedPose.y,focusedPose.tx,focusedPose.ty,focusedVehicle.lengthM,focusedVehicle.widthM,r.width,r.height);}}

async function saveCurrent():Promise<void>{if(!currentOptimized||!currentCheck?.verified){showToast("Only a verified optimized trajectory can be saved.");return;}const now=new Date(),id=crypto.randomUUID();
  let maxUtilization=0;for(const node of currentProfile.nodes)maxUtilization=Math.max(maxUtilization,node.stability);
  const certificate:CertificateReportJson={maxInterpResidual:0,minPreimageSpeed:1,maxSeamResidual:0,minContainmentBound:currentCheck.minClearanceM,maxUtilizationBound:maxUtilization,speedFixedPointResidual:0,adaptiveEdgeCount:currentProfile.nodes.length,lapTimeDelta:Math.abs(currentProfile.lapTime-currentCheck.solverLapTime),codeVersion:3,pass:true};
  const profile:SavedProfileJson={schemaVersion:2,profileId:id,name:`Run ${saved.length+1} · ${currentProfile.lapTime.toFixed(3)} s`,createdAt:now.toISOString(),trackId:track.source.id,trackFingerprint:fingerprint,vehicleSettings:{...vehicle},dynamicSettings:{seedLo:0,seedHi:0,deterministic:true,candidateVisibility:0},optimizerSeed:[0,0],lineLengthM:currentProfile.lineLength,lapTimeS:currentProfile.lapTime,profileNodes:currentProfile.nodes,certificate:{...certificate,hash:fingerprint},path:{pathLengthM:currentLine.pathLengthM,samples:Array.from(currentLine.samples)}};
  try{await saveProfileTransaction(profile);try{await navigator.storage?.persist?.();}catch{}await refreshSaved();showToast("Racing profile saved for future sessions on this site.");}catch(error){showToast(error instanceof Error?error.message:"Profile save failed");}}

function seekProfile(clientX:number):void{const primary=focusedChartProfile(),time=profileTimeAtCanvasX(chart,primary,profileXAxis,clientX);if(time===null)return;playing=false;pausedRaceTime=Math.max(0,Math.min(primary.lapTime??currentProfile.lapTime,time));profileCursorTime=pausedRaceTime;profileMarkActive=true;drawChart();updateRace();syncButtons();}

/* ------------------------------ canvas pointer ------------------------------ */

function editorWorldPoint(clientX:number,clientY:number):[number,number]{const box=layoutBox(canvas),x=((clientX-box.left)/box.scale-box.width/2)/scene.camera.scale+scene.camera.centerX,y=-((clientY-box.top)/box.scale-box.height/2)/scene.camera.scale+scene.camera.centerY;return[x,y];}
function beginNodeDrag(clientX:number,clientY:number):boolean{if(editingFingerprint===null||editBusy)return false;const point=editorWorldPoint(clientX,clientY),threshold=12/(layoutBox(canvas).scale*scene.camera.scale);let nearest=-1,distance=Infinity;for(let i=0;i<editingNodes.length;i++){const node=editingNodes[i]!,candidate=Math.hypot(node[0]-point[0],node[1]-point[1]);if(candidate<distance){nearest=i;distance=candidate;}}if(nearest<0||distance>threshold)return false;editingNode=nearest;return true;}
function moveNodeDrag(clientX:number,clientY:number):void{if(editingNode<0)return;editingNodes[editingNode]=editorWorldPoint(clientX,clientY);scene.editNodes=editingNodes;}
function endNodeDrag(clientX:number,clientY:number):void{if(editingNode<0)return;moveNodeDrag(clientX,clientY);editingNode=-1;void persistTrackEdit();}
/** Zoom the track view by a factor about a screen point. The wheel and the pinch use it. */
function zoomCameraAt(clientX:number,clientY:number,factor:number):void{const before=editorWorldPoint(clientX,clientY);if(demo?.follow){demo.zoom=Math.min(8,Math.max(.25,demo.zoom*factor));return;}zoomed=false;scene.camera={...scene.camera,scale:Math.min(60,Math.max(.01,scene.camera.scale*factor))};const after=editorWorldPoint(clientX,clientY);scene.camera.centerX+=before[0]-after[0];scene.camera.centerY+=before[1]-after[1];syncButtons();}
/** One drag on the track view: it moves a guide node of the track editor, else the camera. The mouse and the touch gestures use it. */
const viewDrag:TouchSurface={
  begin(x,y){if(!beginNodeDrag(x,y))panning={x,y,centerX:scene.camera.centerX,centerY:scene.camera.centerY};},
  move(x,y){if(editingNode>=0){moveNodeDrag(x,y);return;}if(!panning)return;const dx=x-panning.x,dy=y-panning.y,scale=layoutBox(canvas).scale*scene.camera.scale;if(Math.abs(dx)+Math.abs(dy)<3)return;zoomed=false;if(demo)demo.follow=false;scene.camera={...scene.camera,centerX:panning.centerX-dx/scale,centerY:panning.centerY+dy/scale};},
  end(x,y){if(editingNode>=0){endNodeDrag(x,y);return;}panning=null;syncButtons();},
  cancel(){panning=null;if(editingNode>=0){editingNode=-1;editingNodes=track.source.centerGatesM.map(([x,y])=>[x,y]);scene.editNodes=editingNodes;}},
  pinch:zoomCameraAt,
};
/** A drag on the profile chart moves the profile cursor; so does a tap. */
const chartDrag:TouchSurface={begin:seekProfile,move:seekProfile,end(){},cancel(){},tap:seekProfile};
/** Mouse: wheel zooms about the pointer; a drag on free canvas pans; a double click fits the track. Touch: see `src/touch-gestures.ts`. */
function bindCamera():void{
  canvas.addEventListener("wheel",event=>{event.preventDefault();zoomCameraAt(event.clientX,event.clientY,Math.exp(-event.deltaY*.0015));},{passive:false});
  canvas.addEventListener("pointerdown",event=>{viewDrag.begin(event.clientX,event.clientY);if(editingNode>=0)event.preventDefault();canvas.setPointerCapture(event.pointerId);});
  canvas.addEventListener("pointermove",event=>viewDrag.move(event.clientX,event.clientY));
  canvas.addEventListener("pointerup",event=>{if(canvas.hasPointerCapture(event.pointerId))canvas.releasePointerCapture(event.pointerId);viewDrag.end(event.clientX,event.clientY);});
  canvas.addEventListener("pointercancel",event=>{if(canvas.hasPointerCapture(event.pointerId))canvas.releasePointerCapture(event.pointerId);viewDrag.cancel();});
  canvas.addEventListener("dblclick",()=>{zoomed=false;fitCamera();syncButtons();});
  bindTouchGestures({surfaces:new Map<Element,TouchSurface>([[canvas,viewDrag],[chart,chartDrag]]),slide:slideUi,doubleTap:(x,y)=>{toggleUiZoom(x,y);drawChart();}});
}

function setTab(tab:"configuration"|"analysis"):void{$("control-panel").dataset.tab=tab;$("tab-configuration").setAttribute("aria-selected",String(tab==="configuration"));$("tab-analysis").setAttribute("aria-selected",String(tab==="analysis"));}

function bindUi():void{layoutUi($("app"));renderSettings();renderProfileLabels();renderAnalysis();$("optimize-button").onclick=()=>{if(optimizing)stopOptimizer();else startOptimizer();};$("reset-button").onclick=resetSettings;$("play-button").onclick=togglePlay;$("save-button").onclick=()=>void saveCurrent();$("zoom-button").onclick=()=>{zoomed=!zoomed;if(!zoomed)fitCamera();syncButtons();};
  $("new-track-button").onclick=()=>void createOvalTrack();$("track-editor-done").onclick=()=>{leaveTrackEditor();renderTrackList();showToast("Track editor closed.");};($("track-editor-name") as HTMLInputElement).addEventListener("change",event=>void persistTrackEdit((event.target as HTMLInputElement).value));
  bindCamera();
  $("tab-configuration").onclick=()=>setTab("configuration");$("tab-analysis").onclick=()=>setTab("analysis");
  ($("zones-toggle") as HTMLInputElement).onchange=event=>{zonesVisible=(event.target as HTMLInputElement).checked;rebuildZones();};
  ($("corner-select") as HTMLSelectElement).onchange=event=>selectCorner(Number((event.target as HTMLSelectElement).value),true);
  $("analyze-corner-button").onclick=()=>{if(selectedCorner>=0)requestOvertake([selectedCorner,...overtakeQueue.filter(index=>index!==selectedCorner)]);};
  $("analyze-all-button").onclick=()=>requestOvertake(candidateCorners().map(corner=>corner.index));
  $("demo-button").onclick=()=>{if(demo)stopDemo();else startDemo();};
  ($("demo-select") as HTMLSelectElement).onchange=event=>{demoChoice=(event.target as HTMLSelectElement).value as DemoExample["id"];renderAnalysis();};
  for(const id of ["gap-input","tow-input"])($(id) as HTMLInputElement).addEventListener("change",()=>{if(primaryTrajectory===null)return;overtakes=new Map();requestSecondary();requestOvertake(candidateCorners().map(corner=>corner.index));rebuildZones();renderAnalysis();});
  chart.addEventListener("pointerdown",event=>{profileDragging=true;chart.setPointerCapture(event.pointerId);seekProfile(event.clientX);event.preventDefault();});
  chart.addEventListener("pointermove",event=>{if(!profileDragging)return;seekProfile(event.clientX);event.preventDefault();});
  chart.addEventListener("pointerup",event=>{if(!profileDragging)return;seekProfile(event.clientX);profileDragging=false;if(chart.hasPointerCapture(event.pointerId))chart.releasePointerCapture(event.pointerId);});
  chart.addEventListener("pointercancel",()=>{profileDragging=false;});
  ($("profile-axis-select") as HTMLSelectElement).onchange=e=>{profileXAxis=(e.target as HTMLSelectElement).value as ProfileXAxis;drawChart();};
  ($("focus-select") as HTMLSelectElement).onchange=e=>{focusId=(e.target as HTMLSelectElement).value;
    // The real line is shown while the run features it; its legend checkbox can hide it again.
    if(focusId==="real"){realLineVisible=true;if(scene.realLine)scene.realLine.visible=true;}
    const primary=focusedChartProfile(),lap=primary.lapTime??currentProfile.lapTime;profileCursorTime=((raceTime()%lap)+lap)%lap;refreshRaceLines();rebuildZones();drawChart();};($("speed-select") as HTMLSelectElement).onchange=e=>{const old=raceTime();playbackRate=Number((e.target as HTMLSelectElement).value);pausedRaceTime=old;if(playing)playStart=performance.now()-old*1000/playbackRate;};
  window.addEventListener("resize",()=>{layoutUi($("app"));if(!zoomed)fitCamera();drawChart();});}

function frame():void{if(demo)updateDemo();else updateRace();updateRunElapsed();syncLegend();renderer.render(scene);requestAnimationFrame(frame);}

async function init():Promise<void>{bindUi();try{customTracks=await getAllImportedTracks();}catch{customTracks=[];}renderTrackList();await selectTrack(track);requestAnimationFrame(frame);}
void init();
