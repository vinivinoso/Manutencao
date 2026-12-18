const V="0.1.1-beta",ARQ=["/","/manifest.webmanifest","/icon-192.png"];
self.addEventListener("install",e=>{e.waitUntil(caches.open(V).then(c=>c.addAll(ARQ)));});
self.addEventListener("message",e=>{if(e.data==="pular")self.skipWaiting()});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==V).map(x=>caches.delete(x)))));self.clients.claim()});
self.addEventListener("fetch",e=>{const u=new URL(e.request.url);
 if(e.request.method!=="GET"||u.pathname.startsWith("/api/")||u.pathname.startsWith("/_blob/"))return;
 e.respondWith(fetch(e.request).then(r=>{const c=r.clone();caches.open(V).then(x=>x.put(e.request,c));return r}).catch(()=>caches.match(e.request)))});
self.addEventListener("push",e=>{let d={};try{d=e.data.json()}catch(x){}
 e.waitUntil(self.registration.showNotification(d.titulo||"Manutenção Roland",{body:d.texto||"",icon:"/icon-192.png",badge:"/icon-192.png",tag:d.tag||"manutencao"}))});
self.addEventListener("notificationclick",e=>{e.notification.close();
 e.waitUntil(clients.matchAll({type:"window"}).then(l=>{for(const c of l)if("focus"in c)return c.focus();return clients.openWindow("/")}))});
