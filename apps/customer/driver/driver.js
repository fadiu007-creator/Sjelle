const API = "https://saavqlbwffrwxingbnri.supabase.co/functions/v1/sjelle-api/api/v1";
const $=s=>document.querySelector(s);
const state={profile:null,vehicles:[],documents:[],offers:[],jobs:{rides:[],deliveries:[]}};let driverMap=null,driverMarker=null,jobMarkers=[];let offersLoading=false,jobsLoading=false,locationRequestInFlight=false,availabilityChanging=false;
$("#year").textContent=String(new Date().getFullYear());
function initDriverMap(){const el=$("#driver-live-map");if(!el||!window.L||driverMap)return;driverMap=L.map(el).setView([42.55,20.9],8);L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:19,attribution:"&copy; OpenStreetMap contributors"}).addTo(driverMap);setTimeout(()=>driverMap.invalidateSize(),150);}
function updateDriverMap(){if(!window.L)return;initDriverMap();if(!driverMap)return;for(const m of jobMarkers)driverMap.removeLayer(m);jobMarkers=[];const pts=[];const jobs=[...(state.jobs.rides||[]).map(j=>({...j,kind:"ride"})),...(state.jobs.deliveries||[]).map(j=>({...j,kind:"delivery"}))];for(const j of jobs){const locs=j.kind==="ride"?[[j.pickup_lat,j.pickup_lon,"Nisja"],[j.destination_lat,j.destination_lon,"Destinacioni"]]:[[j.pickup_lat,j.pickup_lon,"Restoranti"],[j.delivery_lat,j.delivery_lon,"Klienti"]];for(const [lat,lon,label] of locs){if(typeof lat!=="number"||typeof lon!=="number")continue;const m=L.marker([lat,lon]).addTo(driverMap).bindPopup(label);jobMarkers.push(m);pts.push([lat,lon]);}}if(pts.length){if(driverMarker){driverMap.setView(driverMarker.getLatLng(),Math.max(14,driverMap.getZoom()));}else{driverMap.fitBounds(L.latLngBounds(pts).pad(.18),{maxZoom:15});}$("#driver-map-live-status").textContent="Pikat e punës u përditësuan";}else if(!state.profile?.online){$("#driver-map-live-status").textContent="Je offline";}setTimeout(()=>driverMap.invalidateSize(),150);}
function showAlert(message,kind=""){const el=$("#driver-alert");el.textContent=message;if(kind)el.dataset.kind=kind;else delete el.dataset.kind;}
function token(){try{return JSON.parse(sessionStorage.getItem("sjelle.session")||"null")?.access_token||"";}catch{return "";}}
async function api(path,options={}){const headers=new Headers(options.headers||{});headers.set("accept","application/json");if(token())headers.set("authorization","Bearer "+token());if(options.body&&!(options.body instanceof FormData)&&!headers.has("content-type"))headers.set("content-type","application/json");const res=await fetch(API+path,{...options,headers,cache:"no-store"});let body;try{body=await res.json();}catch{body=null;}if(!res.ok){const e=new Error(body?.error?.message||body?.error?.code||"Kërkesa s’u krye.");e.code=body?.error?.code;throw e;}return body;}
function card(title,subtitle,status){const c=document.createElement("article");c.className="portal-list-card";const h=document.createElement("strong");h.textContent=title;c.append(h);if(subtitle){const p=document.createElement("p");p.textContent=subtitle;c.append(p);}if(status){const b=document.createElement("span");b.className="portal-status "+status;b.textContent=({approved:"Aprovuar",rejected:"Refuzuar",suspended:"Pezulluar",missing:"Mungon",expired:"Skaduar",pending:"Në pritje"})[status]||"Në pritje";c.append(b);}return c;}
async function loadCities(){const r=await api("/cities");const sel=$("#driver-city");sel.replaceChildren();for(const c of r.data||[]){const o=document.createElement("option");o.value=c.slug;o.textContent=c.name+" · "+(c.active?"Aktiv":"Aplikimet pranohen");sel.append(o);}}
async function refreshProfile(){if(!token()){showAlert("Hyr ose krijo llogari në faqen kryesore, pastaj kthehu këtu.", "error");$("#application-section").hidden=false;return;}try{const r=await api("/driver/me");const d=r.data;state.profile=d.profile;state.vehicles=d.vehicles||[];state.documents=d.documents||[];$("#application-section").hidden=Boolean(state.profile);$("#vehicle-section").hidden=!state.profile;$("#documents-section").hidden=!state.profile;$("#availability-section").hidden=!state.profile;$("#offers-section").hidden=!state.profile;$("#jobs-section").hidden=!state.profile;if(!state.profile){showAlert("Nuk ka aplikim shoferi në këtë llogari. Plotëso formularin më poshtë.");return;}showAlert("Aplikimi: "+state.profile.review_status+". Statusi online: "+(state.profile.online?"online":"offline")+".","success");$("#driver-review-tag").textContent=state.profile.review_status==="approved"?"Aprovuar":state.profile.review_status==="rejected"?"Refuzuar":"Në pritje";$("#driver-mode").value=state.profile.selected_mode||"ride";renderVehicles();renderDocuments();$("#driver-location").disabled=!state.profile.online;await Promise.all([loadOffers(),loadJobs()]);}catch(e){if(e.code==="UNAUTHENTICATED"){showAlert("Sesioni ka skaduar. Hyr përsëri nga faqja kryesore.","error");}else showAlert("Nuk mundëm ta lexojmë profilin: "+e.message,"error");}}
function renderVehicles(){const root=$("#vehicle-list");root.replaceChildren();if(!state.vehicles.length){root.textContent="Nuk ka automjet të regjistruar.";return;}for(const v of state.vehicles){const c=card([v.make,v.model,v.color].filter(Boolean).join(" ")||v.vehicle_type,v.registration_number+" · "+v.vehicle_type,v.review_status);root.append(c);}}
function renderDocuments(){
 const required=[["identity","Dokument identiteti"],["driving_licence","Patentë shoferi"],["vehicle_registration","Regjistrimi i automjetit"],["insurance","Sigurimi"]];
 const ordered=[...state.documents].sort((a,b)=>{
  const createdOrder=Date.parse(b.created_at)-Date.parse(a.created_at);
  if(createdOrder)return createdOrder;
  const aId=String(a.id||"").toLowerCase(),bId=String(b.id||"").toLowerCase();
  return bId<aId?-1:bId>aId?1:0;
 });
 const latest=new Map();
 for(const d of ordered)if(!latest.has(d.document_type))latest.set(d.document_type,d);
 const today=new Date().toISOString().slice(0,10);
 const requirements=$("#document-requirements");requirements.replaceChildren();
 for(const [type,label] of required){
  const d=latest.get(type);
  let status="missing",detail="Nuk është ngarkuar. Ngarko këtë dokument për të vazhduar.";
  if(d){
   const expired=Boolean(d.expires_at&&d.expires_at<today);
   status=expired?"expired":d.review_status||"pending";
   if(expired)detail="Dokumenti ka skaduar më "+d.expires_at+". Ngarko një version të vlefshëm.";
   else if(status==="approved")detail="Dokumenti është miratuar.";
   else if(status==="rejected")detail="Dokumenti është refuzuar. "+(d.rejection_reason||"Ngarko një version të ri.");
   else detail="Dokumenti është në pritje të shqyrtimit.";
  }
  requirements.append(card(label,detail,status));
 }
 const root=$("#document-list");root.replaceChildren();
 if(!ordered.length){root.textContent="Nuk ka dokumente të ngarkuara. Lista e mësipërme tregon çfarë mungon.";return;}
 for(const d of ordered){
  const expired=Boolean(d.expires_at&&d.expires_at<today);
  const status=expired?"expired":d.review_status;
  const c=card(({identity:"Identitet",driving_licence:"Patentë shoferi",vehicle_registration:"Regjistrimi i automjetit",insurance:"Sigurimi"}[d.document_type]||d.document_type),[d.document_number_last4?"•••• "+d.document_number_last4:"",d.expires_at?"Skadon: "+d.expires_at:"",d.rejection_reason||""].filter(Boolean).join(" · "),status);
  root.append(c);
 }
}
$("#driver-application").addEventListener("submit",async e=>{e.preventDefault();try{const f=new FormData(e.currentTarget);await api("/driver/apply",{method:"POST",body:JSON.stringify({city:f.get("city"),mode:f.get("mode")})});showAlert("Aplikimi u dërgua. Tani regjistro automjetin dhe ngarko dokumentet.","success");await refreshProfile();}catch(err){showAlert("Aplikimi dështoi: "+err.message,"error");}});
$("#vehicle-form").addEventListener("submit",async e=>{e.preventDefault();const f=new FormData(e.currentTarget);try{await api("/driver/vehicles",{method:"POST",body:JSON.stringify({vehicle_type:f.get("vehicle_type"),registration_number:f.get("registration_number"),make:f.get("make"),model:f.get("model"),color:f.get("color"),capacity:Number(f.get("capacity"))})});e.currentTarget.reset();showAlert("Automjeti u regjistrua për shqyrtim.","success");await refreshProfile();}catch(err){showAlert("Automjeti nuk u regjistrua: "+err.message,"error");}});
$("#document-form").addEventListener("submit",async e=>{e.preventDefault();const f=new FormData(e.currentTarget);try{await api("/driver/documents",{method:"POST",body:f});e.currentTarget.reset();showAlert("Dokumenti u ngarkua në hapësirë private dhe pret shqyrtimin.","success");await refreshProfile();}catch(err){showAlert("Ngarkimi dështoi: "+err.message,"error");}});
function setAvailabilityControlsDisabled(disabled){
 $("#driver-online").disabled=disabled;
 $("#driver-offline").disabled=disabled;
 $("#driver-mode").disabled=disabled;
}
function driverModeLabel(mode){return mode==="delivery"?"Dërgesa":"Udhëtim";}
async function currentDriverLocation(){
 if(!navigator.geolocation)throw new Error("Ky shfletues nuk e mbështet GPS-in. Provo Chrome në HTTPS.");
 const position=await new Promise((resolve,reject)=>navigator.geolocation.getCurrentPosition(resolve,error=>{
  const messages={1:"Lejo Location për Sjelle te cilësimet e shfletuesit.",2:"Telefoni nuk e gjeti GPS-in. Aktivizo Location dhe provo përsëri.",3:"Kërkimi i GPS-it zgjati shumë. Provo përsëri."};
  reject(new Error(messages[error.code]||"GPS nuk është i disponueshëm."));
 },{enableHighAccuracy:true,timeout:10000,maximumAge:5000}));
 if(!Number.isFinite(position.coords.accuracy)||position.coords.accuracy>1500)throw new Error("GPS-i nuk është mjaftueshëm i saktë. Dil në një vend më të hapur dhe provo përsëri (duhet 1,500 m ose më mirë).");
 return {latitude:position.coords.latitude,longitude:position.coords.longitude,accuracy_m:position.coords.accuracy};
}
async function changeDriverMode(){
 const select=$("#driver-mode");
 if(!state.profile)return;
 const previous=state.profile.selected_mode||"ride";
 const next=select.value;
 if(next===previous)return;
 if(availabilityChanging){select.value=previous;return;}
 availabilityChanging=true;setAvailabilityControlsDisabled(true);
 try{
  if(!state.profile.online){
   const result=await api("/driver/availability",{method:"PATCH",body:JSON.stringify({online:false,mode:next})});
   const savedMode=result.data?.selected_mode||next;
   state.profile={...state.profile,online:false,selected_mode:savedMode};
   select.value=savedMode;
   showAlert("Modaliteti "+driverModeLabel(savedMode)+" u ruajt dhe do të zbatohet kur të dalësh online.","success");
   return;
  }
  const location=await currentDriverLocation();
  const result=await api("/driver/availability",{method:"PATCH",body:JSON.stringify({online:true,mode:next,...location})});
  const savedMode=result.data?.selected_mode||next;
  state.profile={...state.profile,online:true,selected_mode:savedMode};
  select.value=savedMode;
  await Promise.all([loadOffers(),loadJobs()]);
  showAlert("Modaliteti u ndryshua në "+driverModeLabel(savedMode)+". Je ende online.","success");
 }catch(error){
  select.value=previous;
  const message=error.code==="DRIVER_HAS_ACTIVE_JOB"?"Përfundo ose anulo punën aktive para se të ndryshosh modalitetin.":error.code==="DRIVER_DOCUMENTS_NOT_APPROVED"?"Dokumentet e identitetit, patentës, regjistrimit dhe sigurimit duhet të jenë të aprovuara dhe të vlefshme.":error.code==="DRIVER_VEHICLE_NOT_APPROVED"?"Duhet të kesh të paktën një automjet të aprovuar me dokumente të vlefshme.":error.code==="CITY_SERVICE_UNAVAILABLE"?"Ky shërbim nuk është aktiv në qytetin tënd.":error.code==="DRIVER_LOCATION_REQUIRED"?"GPS-i nuk është përditësuar. Lejo vendndodhjen dhe provo përsëri.":"Modaliteti nuk u ndryshua: "+error.message;
  showAlert(message,"error");
 }finally{availabilityChanging=false;setAvailabilityControlsDisabled(false);}
}
$("#driver-mode").addEventListener("change",changeDriverMode);
async function setAvailability(online){
 if(availabilityChanging)return;
 availabilityChanging=true;
 const mode=$("#driver-mode").value;
 setAvailabilityControlsDisabled(true);
 try{
  const location=online?await currentDriverLocation():{};
  const result=await api("/driver/availability",{method:"PATCH",body:JSON.stringify({online,mode,...location})});
  if(state.profile)state.profile={...state.profile,online:result.data?.online??online,selected_mode:result.data?.selected_mode||mode};
  showAlert(online?"GPS u verifikua. Je online dhe mund të marrësh oferta.":"Je offline.","success");
  await refreshProfile();
  if(!online&&driverMarker&&driverMap){driverMap.removeLayer(driverMarker);driverMarker=null;$("#driver-map-live-status").textContent="Je offline";}
  if(online)refreshLocationSilently();
 }catch(e){
  if(state.profile?.online)$("#driver-mode").value=state.profile.selected_mode||"ride";
  const messages={
   DRIVER_DOCUMENTS_NOT_APPROVED:"Dokumentet e identitetit, patentës, regjistrimit dhe sigurimit duhet të jenë të aprovuara dhe të vlefshme.",
   DRIVER_VEHICLE_NOT_APPROVED:"Duhet të kesh të paktën një automjet të aprovuar me dokumente të vlefshme.",
   CITY_SERVICE_UNAVAILABLE:"Ky shërbim nuk është aktiv në qytetin tënd.",
   DRIVER_LOCATION_REQUIRED:"GPS-i nuk është përditësuar. Lejo vendndodhjen dhe provo përsëri.",
   DRIVER_NOT_APPROVED:"Aplikimi yt duhet të aprovohet para se të dalësh online.",
  };
  showAlert(messages[e.code]||"Nuk mund të ndryshohet statusi: "+e.message,"error");
 }finally{availabilityChanging=false;setAvailabilityControlsDisabled(false);}
}
$("#driver-online").addEventListener("click",()=>setAvailability(true));$("#driver-offline").addEventListener("click",()=>setAvailability(false));
$("#driver-location").addEventListener("click",()=>{if(!state.profile?.online){showAlert("Dil online për të dërguar vendndodhjen. Vendndodhja nuk dërgohet kur je offline.","error");return;}if(!navigator.geolocation){showAlert("Shfletuesi nuk mbështet vendndodhjen.","error");return;}showAlert("Po marrim vendndodhjen…");navigator.geolocation.getCurrentPosition(async p=>{try{if(!Number.isFinite(p.coords.accuracy)||p.coords.accuracy>1500)throw new Error("GPS-i është i pasaktë. Provo në ambient të hapur (1,500 m ose më mirë).");await api("/driver/location",{method:"POST",body:JSON.stringify({latitude:p.coords.latitude,longitude:p.coords.longitude,accuracy_m:p.coords.accuracy})});showAlert("Vendndodhja u dërgua.","success");if(driverMap){const ll=[p.coords.latitude,p.coords.longitude];if(!driverMarker)driverMarker=L.circleMarker(ll,{radius:9,color:"#244c40",fillColor:"#d6f27a",fillOpacity:1}).addTo(driverMap).bindPopup("Vendndodhja jote");else driverMarker.setLatLng(ll);driverMap.setView(ll,14);$("#driver-map-live-status").textContent="GPS u përditësua";}await loadOffers();}catch(e){showAlert("Vendndodhja nuk u dërgua: "+e.message,"error");}},()=>showAlert("Nuk u lejua ose nuk u mor vendndodhja.","error"),{enableHighAccuracy:true,timeout:10000,maximumAge:30000});});
async function loadOffers(){if(offersLoading||document.visibilityState!=="visible")return;offersLoading=true;try{const r=await api("/driver/offers");state.offers=r.data||[];renderOffers();}catch(e){if(document.visibilityState==="visible")$("#driver-offers").textContent=e.message;}finally{offersLoading=false;}}
function renderOffers(){
 const root=$("#driver-offers");
 root.replaceChildren();
 if(!state.offers.length){root.textContent="Nuk ka oferta aktive. Mbaje vendndodhjen të përditësuar.";return;}
 for(const offer of state.offers){
  const job=offer.job||{};
  const c=card(offer.job_kind==="ride"?"Udhëtim":"Dërgesë",offer.job_kind==="ride"?(job.pickup_label||"Nisja")+" → "+(job.destination_label||"Destinacioni")+" · "+money(job.quoted_amount_cents):((job.restaurant?.name||"Restorant")+" · Porosia "+(job.order_status||"") +" · "+money(job.total_cents)),null);
  const actions=document.createElement("div");
  actions.className="portal-list-actions";
  const actionButtons=[];
  for(const answer of ["accept","reject"]){
   const b=document.createElement("button");
   b.type="button";
   b.className=answer==="accept"?"primary-button":"secondary-button";
   b.textContent=answer==="accept"?"Prano":"Refuzo";
   const offerActionIdempotencyKey=crypto.randomUUID();
   b.addEventListener("click",async()=>{
    if(actionButtons.some(button=>button.disabled))return;
    actionButtons.forEach(button=>button.disabled=true);
    try{
     const result=await api("/driver/offers/"+offer.id+"/respond",{method:"POST",headers:{"idempotency-key":offerActionIdempotencyKey},body:JSON.stringify({response:answer})});
     await Promise.all([loadOffers(),loadJobs()]);
     if(result.data?.status==="city_unavailable"){
      showAlert("Shërbimi në këtë qytet është çaktivizuar. Oferta nuk mund të pranohet.","error");
      return;
     }
     if(result.data?.status==="job_not_available"){
      showAlert("Puna nuk është më e disponueshme. Oferta u hoq nga lista.","error");
      return;
     }
     if(result.data?.status==="expired"){
      showAlert("Oferta ka skaduar. Lista u rifreskua.","error");
      return;
     }
     const expectedStatus=answer==="accept"?"accepted":"rejected";
     if(result.data?.status!==expectedStatus){
      showAlert("Serveri nuk e konfirmoi pranimin ose refuzimin e ofertës. Rifresko listën.","error");
      return;
     }
     showAlert(answer==="accept"?"Oferta u pranua.":"Oferta u refuzua.","success");
    }catch(err){
     actionButtons.forEach(button=>button.disabled=false);
     if(["OFFER_EXPIRED","DRIVER_NOT_AVAILABLE","JOB_NOT_AVAILABLE"].includes(err.code)){
      await Promise.allSettled([loadOffers(),loadJobs()]);
     }
     showAlert("Nuk u përditësua oferta: "+err.message,"error");
    }
   });
   actionButtons.push(b);
   actions.append(b);
  }
  c.append(actions);
  root.append(c);
 }
}
function money(cents){return new Intl.NumberFormat("sq-XK",{style:"currency",currency:"EUR"}).format((Number(cents)||0)/100);}
function addNavigationLink(container,label,lat,lon){if(typeof lat!=="number"||typeof lon!=="number"||!Number.isFinite(lat)||!Number.isFinite(lon)||lat < 41.7||lat > 43.4||lon < 19.7||lon > 22.0)return;const a=document.createElement("a");a.className="secondary-button";a.href="https://www.google.com/maps/dir/?api=1&destination="+encodeURIComponent(lat+","+lon);a.target="_blank";a.rel="noopener noreferrer";a.textContent=label;a.setAttribute("aria-label",label);container.append(a);}
async function loadJobs(){if(jobsLoading||document.visibilityState!=="visible")return;jobsLoading=true;try{const r=await api("/driver/jobs");state.jobs=r.data||{rides:[],deliveries:[]};renderJobs();}catch(e){if(document.visibilityState==="visible")$("#driver-jobs").textContent=e.message;}finally{jobsLoading=false;}}
function renderJobs(){const root=$("#driver-jobs");root.replaceChildren();const jobs=[...(state.jobs.rides||[]).map(j=>({...j,kind:"ride"})),...(state.jobs.deliveries||[]).map(j=>({...j,kind:"delivery"}))];if(!jobs.length){root.textContent="Nuk ka punë aktive.";updateDriverMap();return;}for(const job of jobs){const isRide=job.kind==="ride";const order=job.order||{};const title=isRide?(job.pickup_label+" → "+job.destination_label):(job.restaurant?.name||"Dërgesë");const paymentMethod=isRide?job.payment_method:order.payment_method;const paymentLabel=paymentMethod==="cash"?"Pagesa cash":paymentMethod==="online"?"Pagesa online (jo aktive)":"Pagesa e paverifikuar";const details=isRide?("Statusi: "+job.status+" · "+money(job.quoted_amount_cents)+" · "+paymentLabel):("Statusi: "+job.status+" · "+(order.delivery_address_text||"Adresa e dërgesës") +" · "+money(order.total_cents)+" · "+paymentLabel);const c=card(title,details,null);const navigation=document.createElement("div");navigation.className="portal-list-actions";if(isRide){addNavigationLink(navigation,"Navigo te nisja",job.pickup_lat,job.pickup_lon);addNavigationLink(navigation,"Navigo te destinacioni",job.destination_lat,job.destination_lon);}else{addNavigationLink(navigation,"Navigo te restoranti",job.restaurant?.latitude,job.restaurant?.longitude);addNavigationLink(navigation,"Navigo te klienti",job.delivery_lat,job.delivery_lon);}if(navigation.childElementCount)c.append(navigation);const next=isRide?({driver_assigned:"driver_arriving",driver_arriving:"driver_arrived",driver_arrived:"in_progress",in_progress:"completed"}[job.status]):({assigned:"arriving",arriving:"arrived",arrived:"picked_up",in_progress:"delivered"}[job.status]);if(next){const actions=document.createElement("div");actions.className="portal-list-actions";const b=document.createElement("button");b.type="button";b.className="primary-button";b.textContent=({driver_arriving:"Po shkoj te klienti",driver_arrived:"Kam arritur",in_progress:"Nis udhëtimin",completed:"Përfundo udhëtimin",arriving:"Po shkoj te restoranti",arrived:"Kam arritur te restoranti",picked_up:"Mora porosinë",delivered:"Shëno si dorëzuar"})[next]||next;const statusIdempotencyKey=crypto.randomUUID();if(next==="picked_up"&&!order.ready_at){b.disabled=true;b.title="Restoranti duhet ta shënojë porosinë gati.";b.textContent="Në pritje që porosia të jetë gati";}b.addEventListener("click",async()=>{const terminal=next==="completed"||next==="delivered";if(terminal&&paymentMethod==="online"){showAlert("Pagesa online nuk është aktive ende. Përdor pagesën cash për këtë MVP.","error");return;}if(terminal&&paymentMethod!=="cash"){showAlert("Metoda e pagesës nuk u verifikua. Rifresko punët para përfundimit.","error");return;}const cash=terminal&&paymentMethod==="cash";if(cash&&!confirm("A i more paratë cash nga klienti?"))return;b.disabled=true;try{await api("/driver/jobs/"+job.kind+"/"+job.id+"/status",{method:"POST",headers:{"idempotency-key":statusIdempotencyKey},body:JSON.stringify({status:next,cash_collected:cash})});await loadJobs();showAlert("Statusi i punës u përditësua.","success");}catch(err){b.disabled=false;const message=err.code==="DRIVER_VERIFICATION_REQUIRED"?"Dokumentet ose automjeti nuk janë më të verifikuara. Kontakto administratën para nisjes së udhëtimit ose marrjes së porosisë.":err.message;showAlert("Puna s’u përditësua: "+message,"error");}});actions.append(b);c.append(actions);}if(isRide&&["driver_assigned","driver_arriving","driver_arrived"].includes(job.status)){const cancel=document.createElement("button");cancel.type="button";cancel.className="secondary-button";cancel.textContent="Anulo udhëtimin";const cancellationIdempotencyKey=crypto.randomUUID();cancel.addEventListener("click",async()=>{if(!confirm("A dëshiron ta anulosh këtë udhëtim? Klienti do të njoftohet dhe nuk do të regjistrohet pagesë."))return;cancel.disabled=true;try{await api("/driver/jobs/ride/"+job.id+"/status",{method:"POST",headers:{"idempotency-key":cancellationIdempotencyKey},body:JSON.stringify({status:"cancelled_by_driver"})});await Promise.all([loadJobs(),loadOffers()]);showAlert("Udhëtimi u anulua. Klienti mund të rezervojë përsëri.","success");}catch(err){cancel.disabled=false;showAlert("Udhëtimi nuk u anulua: "+err.message,"error");}});c.append(cancel);}root.append(c);}updateDriverMap();}
$("#offers-refresh").addEventListener("click",loadOffers);$("#jobs-refresh").addEventListener("click",loadJobs);
initDriverMap();
loadCities().catch(()=>showAlert("Qytetet s’u ngarkuan. Provo prapë.","error"));
refreshProfile();

setInterval(()=>{if(document.visibilityState==='visible'&&token()&&state.profile){loadOffers();loadJobs();}},15000);
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'&&token()&&state.profile){loadOffers();loadJobs();}});

function refreshLocationSilently(){
 if(locationRequestInFlight||document.visibilityState!=="visible"||!state.profile?.online||!token()||!navigator.geolocation)return;
 locationRequestInFlight=true;
 navigator.geolocation.getCurrentPosition(async p=>{
  try{
   if(!Number.isFinite(p.coords.accuracy)||p.coords.accuracy>1500){if(document.visibilityState==="visible")$("#driver-map-live-status").textContent="GPS i pasaktë ("+Math.round(p.coords.accuracy)+" m) · po presim sinjal më të mirë";return;}
   await api("/driver/location",{method:"POST",body:JSON.stringify({latitude:p.coords.latitude,longitude:p.coords.longitude,accuracy_m:p.coords.accuracy})});
   const ll=[p.coords.latitude,p.coords.longitude];
   if(driverMap){if(!driverMarker)driverMarker=L.circleMarker(ll,{radius:9,color:"#244c40",fillColor:"#d6f27a",fillOpacity:1}).addTo(driverMap).bindPopup("Vendndodhja jote");else driverMarker.setLatLng(ll);$("#driver-map-live-status").textContent="Live · "+new Date().toLocaleTimeString("sq-XK",{hour:"2-digit",minute:"2-digit"});}
  }catch(e){if(document.visibilityState==="visible")showAlert("Lokacioni s’u përditësua: "+e.message,"error");}
  finally{locationRequestInFlight=false;}
 },()=>{locationRequestInFlight=false;if(document.visibilityState==="visible")showAlert("Lejo qasjen në lokacion që të marrësh oferta afër teje.","error");},{enableHighAccuracy:true,timeout:8000,maximumAge:5000});
}
setInterval(()=>{if(document.visibilityState==="visible"&&state.profile?.online)refreshLocationSilently();},10000);
