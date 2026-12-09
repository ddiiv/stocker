# Deploy en Railway

Cuatro servicios en el mismo proyecto y environment:

| Servicio | Carpeta | Dominio público | Arranque |
|---|---|---|---|
| `backend` | `back/stocker` | **no** | `npm start` (= `node --max-old-space-size=512 index.js`) |
| `app` | `front/stocker` | sí | `npm start` |
| `backoffice` | `front/backoffice` | sí | `npm start` |
| `landing` | `front/landing` | sí | `npm start` |

El backend **no lleva dominio público**. Los tres frontends le hablan por la red
privada (`backend.railway.internal`) y hacen de proxy en `/api`. Así el único
camino a la API pasa por un servicio propio, y las cookies de sesión comparten
origen con quien las usa — que es lo que permite `SameSite=Strict` sin
excepciones.

La red privada de Railway resuelve sólo por IPv6, y su DNS interno tarda unos
segundos en levantar cuando arranca un contenedor. Por eso el backend escucha en
`::` y los proxies reintentan.

---

## Variables del backend

### Obligatorias

```bash
NODE_ENV=production
JWT_SECRET=                  # 64+ caracteres aleatorios. Rotarlo cierra todas las sesiones.
DATABASE_URL=                # la que inyecta el Postgres de Railway
```

### Dominios — de acá sale el CORS

```bash
FRONTEND_DOMAIN=app.tudominio.com
BACKOFFICE_DOMAIN=admin.tudominio.com
LANDING_DOMAIN=tudominio.com
```

Son **exactos**. Antes se aceptaba cualquier subdominio de `railway.app` y
`vercel.app` por patrón, o sea que cualquiera que levantara un sitio ahí podía
hacerle pedidos con credenciales a esta API. Ya no: lo que no está en estas
variables no entra.

### Cuántos proxies hay delante

```bash
TRUST_PROXY_HOPS=2
```

**Ponelo antes que `BACKOFFICE_IPS`, o la lista te deja afuera.**

Express usa este número para elegir cuál de las direcciones de `X-Forwarded-For`
es el cliente: descarta las N de la derecha y toma la siguiente. El armado de
este proyecto tiene dos saltos —edge de Railway → servicio del front → backend—
así que **2** es el valor correcto.

**Nunca pongas `true` ni un número más alto que la cantidad real de proxies.**
Cualquiera puede mandar un `X-Forwarded-For` inventado; el edge le agrega la IP
verdadera detrás. Con el número exacto, la dirección falsa queda a la izquierda
de la real y se descarta sola. Con un número alto, se la lee a ella. Medido
sobre la cadena `1.2.3.4(falsa), 152.233.23.193(real), 100.64.0.7(edge)`:

| `trust proxy` | `req.ip` | Resultado |
|---|---|---|
| 1 | `100.64.0.7` | lee un proxy — la lista nunca coincide |
| **2** | `152.233.23.193` | **correcto** |
| 3 | `1.2.3.4` | ✖ lee lo que inventó el atacante |
| `true` | `1.2.3.4` | ✖ lee lo que inventó el atacante |

Equivocarse **para abajo** rompe cosas pero no abre nada: la lista de IPs no
coincide y todos los usuarios comparten un contador de límites. Equivocarse
**para arriba** deja saltear la lista y los límites con una cabecera inventada.
Por eso el código recorta cualquier valor mayor a 4 y lo avisa en el arranque:
un tipeo no puede convertir la cabecera del cliente en la fuente de la verdad.

Lo que hace que esto sea seguro de entrada es que **el backend no tiene dominio
público**. Sólo lo alcanzan los servicios del front por la red privada, así que
los saltos de la derecha —los que se descartan— son siempre los nuestros.

Para comprobarlo, desde tu navegador:

```
https://TU-BACKOFFICE/api/mi-ip
```

Si devuelve tu IP pública, el número está bien. Si devuelve algo que empieza en
`fd`, `10.`, `100.64.` o `192.168.`, está leyendo un salto interno: subí el
número. El backend además lo avisa en los logs cuando rechaza una IP que parece
interna, porque desde afuera eso se ve igual que "mi IP no está autorizada" y se
pierde mucho tiempo ahí.

La IP que se guarda con cada sesión (la que el dueño ve en la lista de
sesiones de su cuenta) también sale de acá: con el número mal, todas las
sesiones muestran la IP del proxy.

### Sesiones del dueño por plan

```bash
SESIONES_LIMITE=sombra   # sombra (por omisión) | activo | off
```

Cada plan tiene un tope de sesiones **del dueño** abiertas a la vez
(`plans.maxSesiones`, editable desde el backoffice; vacío = sin tope). Un
celular cuenta como una más. Las de los empleados no tienen tope: se registran
y se ven, nada más.

- `sombra`: se cuenta y se deja en el log (`modo sombra: el dueño superó el
  tope…`) sin cerrar nada. Sirve para ver cuántos dueños topan antes de
  prenderlo.
- `activo`: al entrar pasado el tope, se cierra sola la sesión del dueño con
  **menos actividad reciente** y el ingreso nuevo entra. Nunca se rechaza un
  login. El dispositivo desplazado ve el motivo (`SESION_DESPLAZADA`).
- `off`: ni se cuenta.

Un valor mal escrito cae en `sombra`. El modo efectivo se imprime en el
arranque, en el resumen de configuración.

Al desplegar la versión que trajo la tabla de sesiones, **todos tienen que
volver a entrar una vez**: los tokens emitidos antes no llevan identificador
de sesión y dejan de valer.

### Acceso al backoffice

```bash
BACKOFFICE_IPS=2800:2141:e000::/48
```

Acepta tres formas, separadas por coma:

| Forma | Ejemplo | Cuándo |
|---|---|---|
| Dirección | `181.168.42.241` | IP fija |
| Prefijo | `181.168.42.0/24` · `2800:2141:e000::/48` | la IP se mueve dentro de un bloque |
| **Nombre** | `mi-casa.duckdns.org` | IP dinámica: se resuelve en cada pedido |

El nombre es la salida de fondo a una conexión residencial. Una IP de Fibertel,
Telecom o cualquier ISP doméstico es dinámica: cambia cada tanto y cada cambio
deja al operador afuera hasta que edite la variable a mano. Casi todos los
routers traen un cliente de DNS dinámico gratis (DuckDNS, No-IP); apuntando la
lista al nombre, sigue a la IP solo.

Se resuelve con una cache de un minuto, así que no hay una consulta DNS por
pedido. Si el DNS falla se usa el último valor conocido, y si nunca resolvió, se
cierra: en un control de acceso, no saber es no pasar.

**Sin esta variable el panel queda abierto a internet.** Se eligió así para no
dejar a nadie afuera de su propio panel en el primer deploy, pero el arranque lo
grita en los logs y la pantalla de Seguridad lo muestra en rojo.

Para saber qué IP cargar, abrí `https://TU-BACKOFFICE/api/mi-ip` desde el
navegador con el que vas a entrar.

**Cargá un prefijo, no una dirección suelta.** Una IPv6 doméstica completa
(`/128`) cambia cada vez que el router renegocia, y cada cambio te deja afuera.
El prefijo que te asigna el proveedor es estable: de
`2800:2141:e000:88f:8118:6819:ae53:3b89` conviene cargar
`2800:2141:e000::/48`, que cubre todo el bloque.

**Si navegás con VPN, esto no sirve como está.** Un nodo de salida de VPN es un
pool compartido: la dirección rota entre visitas, y el prefijo que la abarca
abarca también a todos los demás clientes de esa VPN. Allowlistear ese rango no
es "sólo yo", son miles de desconocidos. Para saber si te está pasando, mirá el
reverse DNS de la IP que te devuelve `/api/mi-ip`: si resuelve a un proveedor de
hosting o CDN en vez de a tu ISP, estás saliendo por una VPN.

Tres salidas, de mejor a peor:

1. Apagá la VPN para entrar al panel y allowlisteá la IP real de tu conexión.
2. Si querés seguir con VPN, conseguí una IP dedicada y allowlisteá ésa.
3. Dejá `BACKOFFICE_IPS` vacía y apoyate en el segundo factor y el bloqueo por
   intentos. Es una capa menos, pero es honesto: mejor eso que una lista que
   parece cerrada y deja pasar a un pool entero.

Aun sin VPN, una IP doméstica se puede mover. Si se te corta el acceso, es lo
primero a revisar — y es la razón de que el segundo factor siga siendo
obligatorio: la IP es una capa, no la única.

`/api/mi-ip` además te dice si la IP con la que estás entrando pasaría la lista
actual, así podés verificar el valor antes de quedarte afuera.

`BACKOFFICE_IPS` se lee en el **backend**, que es donde corre el control.
Cargarla en el servicio del backoffice no hace nada.

Cuando una IP queda afuera, la API responde **404 y no 403**. Un 403 le confirma
a quien está escaneando que el backoffice está en esa URL y que sólo le falta
estar en la lista.

### Cobro de suscripciones

```bash
MP_ACCESS_TOKEN=             # Access Token de producción de tu app de Mercado Pago
MP_WEBHOOK_URL=https://<app-publica>/api/billing/webhook/mercadopago
MP_WEBHOOK_SECRET=           # Webhooks → clave secreta, en la misma pantalla
MP_BACK_URL=https://<app-publica>/cuenta/suscripcion
```

Las dos URLs tienen que ser el **dominio público de la app**, el que abre el
cliente en el navegador. Con `localhost` no falla nada visible: el pago se
genera, el cliente paga, y el aviso se manda a una dirección que no existe — la
plata entra y la cuenta queda sin activar. Por eso el arranque y la pantalla de
Cobros lo marcan como error y no como detalle.

Un token que empiece con `TEST-` funciona igual y no mueve plata real: sirve
para probar el flujo entero. La pantalla de **Cobros** del backoffice avisa en
qué modo estás.

Sin `MP_WEBHOOK_URL` los pagos no se acreditan solos y hay que aprobarlos a
mano. Igual existe el botón «Ya pagué», que le pregunta directamente a Mercado
Pago — es la red de contención cuando un aviso no llega.

### Transferencia bancaria

```bash
BANCO_TITULAR=
BANCO_CUIT=
BANCO_CBU=
BANCO_ALIAS=
```

Sin esto, la pantalla de pago del cliente cae al contacto por mail.

### Dónde quedan los PDF

En el disco del contenedor, que en Railway es **efímero**: se borra en cada
deploy. Y está bien que así sea, porque nada depende de esos archivos.

Los comprobantes se regeneran desde la base cada vez que se piden:

| Qué | Endpoint | De dónde sale |
|---|---|---|
| Ticket de venta | `GET /api/sales/:id/ticket` | se arma en el momento |
| Factura | `GET /api/invoices/:id/pdf` | se arma en el momento |
| Etiquetas | `POST /api/products/etiquetas` | se arma en el momento |

El archivo en disco existe sólo mientras se adjunta a un mail, y se borra apenas
sale. `PDF_STORAGE_PATH` sigue existiendo para ese uso temporal; no hace falta un
volumen persistente.

**La carpeta no se sirve por HTTP.** Estuvo montada en `/storage/pdfs` con
`express.static` y sin autenticación: con nombres como
`factura-0008-00000012-45.pdf` —número de comprobante e id de fila, los dos
enteros chicos— cualquiera que alcanzara el backend podía enumerar las facturas
de todos los negocios. No estaba expuesto a internet porque el backend no tiene
dominio público y los frontends sólo reenvían `/api`, pero eso es una decisión
de despliegue que puede cambiar. La ruta se retiró.

Si en algún momento hiciera falta guardar comprobantes de verdad —una copia
inmutable de lo emitido, por ejemplo— no alcanza con un volumen de Railway: hay
que mandarlos a un almacenamiento de objetos (S3, R2) y guardar la URL. Hoy no
hace falta: el CAE, el número y los importes están en la base, que es lo que
respalda la factura ante ARCA.

### Fotos de producto

Para los negocios que no tienen tienda isu, Stocker guarda las fotos que se cargan
en el detalle del producto (cada foto son 4 archivos: 400, 800 y 1200 en webp, y
la 1200 en jpg, porque Mercado Libre sólo acepta JPG y PNG). Las variables van sin
valor en `.env.example`.

| Variable | Dónde | Para qué |
|---|---|---|
| `R2_CUENTA`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | backend | el bucket R2 (los mismos nombres que usa isu). Tienen que estar las cuatro |
| `CDN_IMAGENES` | backend **y** app | la dirección pública del bucket (`https://fotos.<dominio>`). El backend arma con ella las URL; la `app` la suma a la CSP (`img-src`) al arrancar: hay que redeployarla |
| `FOTOS_DIR` | backend | alternativa sin R2: una carpeta en un volumen de Railway. Con `CDN_IMAGENES=https://<app>/api/fotos`. Ata el backend a una sola réplica |

- Usá un bucket **propio de Stocker** (no el de isu: se mezclarían los clientes), con
  un dominio público y un token con escritura sólo sobre ese bucket.
- **Sin R2 ni `FOTOS_DIR` (lo normal para pocas fotos): las fotos se guardan en la base de datos** (tabla
  `foto_archivos`, la crea `sync`). No hace falta configurar nada: sobreviven a los deploys y entran
  en los respaldos de la base. La dirección pública para Mercado Libre sale de `FRONTEND_URL`
  (`https://<front>/api/fotos`). Con muchas fotos conviene pasar a R2 (cada foto ocupa unos 400 KB).
- Con R2 a medias (alguna variable pero no las cuatro) o sin `CDN_IMAGENES`, tampoco se
  sube, y el aviso queda en el log al arrancar.
- El backend no tiene dominio público: en modo disco o base las sirve `GET /api/fotos/*` (pública,
  sin sesión, con su propio limitador antes del de ráfagas) a través del dominio del front.
- Cada negocio elige de dónde salen las fotos de Mercado Libre (`businesses.fuenteFotos`):
  `tienda` (lo que ya había: las cuentas existentes quedan así) o `stocker`. Es una
  columna nueva que `ensureColumns` agrega en NULL (= `tienda`), y la tabla `product_fotos`
  la crea `sync`: sin pasos manuales.
- Topes: 5 por color y 5 generales por producto, 5000 fotos por negocio (unos 2,5 GB), 300
  subidas por hora y por negocio.
- Con la fuente `stocker` **no hay guía de talles** (la da la tienda isu): Mercado Libre
  la exige en ropa y las variantes quedan bloqueadas con `SIN_GUIA_ISU`. Sirve para las
  fotos de las publicaciones que ya existen; publicar ropa nueva en tanda queda pendiente.

### SKU de las variantes

No lleva variables. Sí tiene un cambio de esquema que corre solo en el primer
arranque y conviene mirar en los logs del deploy:

```
[schema] variantes: heredar el negocio del producto
[schema] índice uq_variants_business_sku creado
[schema] uq_variants_sku retirado (lo reemplaza uq_variants_business_sku)
```

Reemplaza el índice único de `sku` por uno de `(businessId, sku)`. El anterior
era global: el primer negocio que registraba «REMERA-NEG-M» se lo sacaba a todos
los demás clientes de Stocker, y el que llegaba segundo veía un error que
nombraba un índice de la base. Con SKU genéricos entre locales de ropa, eso pasa
seguido.

Las tres líneas van juntas. Si aparece sólo la primera, el índice se reintenta
en el próximo arranque: no se crea hasta que ninguna variante quede sin negocio,
porque un índice único trata a los NULL como un valor más y se crearía mal.

### Escaneo con la cámara

No lleva variables: el lector va entero en el navegador y no manda ninguna
imagen a ningún lado. Dos cosas del deploy que sí importan:

**Tiene que ser HTTPS.** Sin contexto seguro el navegador no entrega la cámara,
y el botón no aparece nunca. En Railway ya viene con certificado, así que sale
solo; sólo se rompe si alguien entra por IP o por HTTP a mano.

**El WebAssembly se sirve desde nuestro propio dominio.** Los navegadores sin
lector propio —Safari de iOS, Firefox— descargan 1,1 MB de decodificador la
primera vez. La librería, si no se le dice nada, lo baja de un CDN público; acá
se le indica el archivo del build. Es a propósito: el wifi de un local con el
proxy del proveedor filtrando dominios raros dejaría el escáner muerto y sin
explicación, y de paso le avisaría a un tercero cada vez que un empleado abre el
escáner. Se descarga una sola vez y queda cacheado como el resto de los assets.

### WhatsApp

```bash
WHATSAPP_META_TOKEN=
WHATSAPP_META_PHONE_NUMBER_ID=
WHATSAPP_TEMPLATE_NAME=            # opcional pero importante, ver abajo
WHATSAPP_TEMPLATE_LANG=es_AR

# Segundo factor por WhatsApp (opcional). Plantilla APARTE de la de ventas.
WHATSAPP_META_WABA_ID=             # id de la cuenta de WhatsApp Business, para crear la plantilla
WHATSAPP_OTP_TEMPLATE=             # nombre de la plantilla de códigos
WHATSAPP_OTP_TEMPLATE_LANG=es_AR
WHATSAPP_OTP_TEMPLATE_BOTON=copiar # sólo si la plantilla tiene botón de copiar
```

Cada venta cobrada dispara dos mensajes distintos: al cliente su comprobante, y
al negocio el detalle de lo vendido. El del negocio va al `ownerTelefono` o, si
no está, al `telefono` del negocio.

**Dos cosas de la API de Meta que conviene saber antes de contar con esto:**

Sólo se puede mandar texto libre dentro de las 24 h desde el último mensaje que
el cliente le escribió al número. Fuera de esa ventana Meta sólo acepta
*templates* aprobados en Business Manager. El servicio lo intenta como texto y
reintenta con el template de `WHATSAPP_TEMPLATE_NAME` si Meta lo rechaza — sin
ese template configurado, los mensajes a clientes que nunca escribieron
simplemente no llegan y queda en el log.

Y cada mensaje fuera de la ventana se cobra. Por eso Stocker ya no le manda al
dueño un aviso por cada venta (ni por WhatsApp ni por mail): la venta queda
registrada en el sistema. Sólo el cliente recibe su comprobante.

#### La plantilla del segundo factor

Es **otra** plantilla, no la de las ventas, y no se puede reutilizar aquélla:
los códigos de un solo uso tienen que ir en una plantilla de categoría
`AUTHENTICATION`, y la de ventas es `UTILITY`. Mandar un código como texto
libre, además de no llegar fuera de la ventana de 24 h, es motivo de sanción
sobre el número.

Por eso el envío del código **no intenta texto primero**: va directo por
plantilla. Ese primer intento sería una llamada perdida y un error en el log en
cada login.

Para crearla:

```bash
node scripts/whatsapp-plantilla.js crear   # la da de alta en Meta
node scripts/whatsapp-plantilla.js ver     # cómo va la aprobación
```

El cuerpo del mensaje no se redacta: en las plantillas de autenticación lo fija
y lo traduce Meta ("{{1}} es tu código de verificación"). Lo único que se elige
es la advertencia de seguridad, el aviso de vencimiento y el botón. El script la
crea con botón de **copiar código**, que funciona en cualquier teléfono; los
otros tipos —one-tap, zero-tap— necesitan una app Android firmada y declarada
ante Meta, que acá no aplica porque el cliente entra por el navegador.

Hasta que la plantilla esté aprobada y su nombre esté en `WHATSAPP_OTP_TEMPLATE`,
la app **no ofrece** WhatsApp como segundo factor. Es a propósito: ofrecer un
canal que no puede entregar deja a la persona esperando un código que no va a
llegar, en la pantalla de entrar y sin otra forma de pasar.

### Mail

```bash
MAIL_USER=
MAIL_PASS=                   # contraseña de aplicación, no la de la cuenta
MAIL_FROM="Stocker" <no-reply@tudominio.com>
BACKOFFICE_EMAIL=stockerbackofficenoreply@gmail.com
```

`BACKOFFICE_EMAIL` recibe los pedidos de baja de cuenta. Es una variable para
poder mudarla al dominio propio sin tocar código.

### Cotizaciones de desarrollos a medida (Plataformas)

```bash
COTIZACIONES_EMAIL=          # opcional: si falta, va a la casilla de soporte (MAIL_SOPORTE)
COTIZACIONES_WHATSAPP=       # opcional: sólo dígitos con código de país (5491100000000)
```

Cuando un cliente pide cotizar su portal mayorista o conectar su tienda
propia, el pedido **se guarda primero** (backoffice → Cotizaciones) y el mail
de aviso sale después, sin esperarlo: si el correo falla, el pedido no se
pierde y la fila dice que el mail no salió. Sin `COTIZACIONES_WHATSAPP` la
pantalla no ofrece el botón de WhatsApp (es un enlace wa.me con el texto
escrito, no la API de Meta).

Tienda propia y portal mayorista son funciones del plan (desde el Pro). Al
primer arranque de esta versión, todo negocio que ya tenía una credencial viva
de tienda o de portal la conserva aunque su plan no la incluya: el log dice
`el negocio N conserva …`. Corre una sola vez (marca
`herencia:conexionesPropias` en `platform_settings`).

### ARCA

```bash
ARCA_STOCKER_CUIT=
ARCA_CERT_B64=
ARCA_KEY_B64=
```

Los `.pem` van en base64 en la variable, nunca como archivo en el repo:
`storage/` está en `.gitignore` justamente por eso.

---

## Variables de los frontends

Cada front necesita saber a dónde reenviar `/api`. La forma más corta y la que
no depende de que nada resuelva:

```bash
API_INTERNAL_URL=http://<servicio-backend>.railway.internal:3000
```

La alternativa es `BACKEND_DOMAIN` + `BACKEND_PORT`, que se arman solos si
apuntan al servicio del backend.

**Cuidado con las referencias anidadas de Railway.** Una variable compartida que
a su vez referencia a otro servicio —`shared.BACKEND_DOMAIN` definida como
`${{svc.RAILWAY_PRIVATE_DOMAIN}}`, y el servicio usando `${{shared.BACKEND_DOMAIN}}`—
son dos niveles de indirección y puede llegar vacía. Cuando pasa, el front no
tiene a dónde reenviar. Antes caía a `localhost:3000` en silencio y el síntoma
era un `ECONNREFUSED` que no decía nada sobre la causa; ahora el servicio no
arranca y el log dice qué miró y qué encontró.

Si tenés dudas, referenciá el servicio directo en vez de pasar por `shared`:

```bash
BACKEND_DOMAIN=${{stockerback.RAILWAY_PRIVATE_DOMAIN}}
BACKEND_PORT=${{stockerback.PORT}}
```

El backoffice acepta además `BACKOFFICE_PORT` si querés fijar el suyo, y la
página pública `LANDING_PORT`.

### La página pública: cómo desplegarla

`front/landing` es un repo aparte. Los cambios de acá no llegan solos al
servicio: hay que commitear y pushear en **ese** repo.

Y el servicio en Railway tiene que dejar de ser estático:

| Ajuste | Valor |
|---|---|
| Start command | `npm start` |
| `API_INTERNAL_URL` | `http://<servicio-backend>.railway.internal:3000` |

Sin el start command, Railway sirve el HTML suelto y el `server.js` nunca corre
— o sea que la página no puede preguntarle nada al backend y todo lo que se
cambie en el backoffice queda invisible. Es exactamente el síntoma de "modifico
y no se modifica".

Para comprobar que quedó bien, `https://<landing>/api/public/landing` tiene que
devolver JSON. Si devuelve el HTML de la página, el proxy no está andando.

### La página pública necesita el proxy

Antes se servía como archivo suelto, y por eso lo que se cambiaba en el
backoffice no se veía nunca: la página no tenía a quién preguntarle. Ahora tiene
su propio `server.js` que reenvía `/api/public` al backend, así que los precios y
el contacto se leen en cada visita y los cambios aparecen sin volver a publicar
nada.

Sólo reenvía `/api/public`, que es la única parte de la API sin sesión.
Reenviar todo `/api` convertiría a un sitio público en otra puerta hacia el login
y el backoffice, sin ninguna razón.

Si el backend no responde, la página muestra los valores escritos en el HTML.
Pueden estar viejos, pero se ve completa — una página comercial que dice
"cargando…" es peor que una desactualizada.

El botón «Entrar» de la página apunta a `FRONTEND_URL` (o `FRONTEND_DOMAIN`),
que ya existen para el CORS — así el dominio del sistema no queda escrito en dos
lugares. Se puede pisar desde el backoffice con el ajuste **«A dónde lleva el
botón Entrar»**.

`LANDING_DOMAIN` en el **backend** habilita además el acceso «Ver la página»
desde el backoffice. Sin esa variable el enlace no aparece, en vez de apuntar a
un dominio escrito a mano que quede viejo.

---

## Alta del superusuario

Una sola vez, desde la consola del servicio backend en Railway:

```bash
node scripts/crear-superuser.js "Nombre Apellido" mail@dominio.com
```

Pide la contraseña sin eco, muestra la clave del segundo factor, espera a que la
cargues en Google Authenticator y la activa contra el código. Al terminar ya
podés entrar.

No hay endpoint que cree superusuarios: si existiera, sería el camino más corto
para tomar la plataforma entera.

---

## Qué protege qué

Vale separarlo, porque no todo lo que suena a seguridad hace lo mismo.

**Contra adivinar contraseñas.** Dos capas que miran cosas distintas. El
limitador de peticiones corta a los 5 intentos por minuto, o sea el ataque
rápido. El bloqueo por fallos cuenta **fallos**, no pedidos: 5 contra una misma
cuenta o 30 desde una misma IP en 15 minutos, con la duración escalando de 15
minutos a 6 horas según la insistencia del día. Eso es lo que agarra al ataque
lento — cuatro intentos por minuto durante una noche no toca nunca el limitador
y prueba miles de contraseñas.

El tope por IP es holgado a propósito: una IP no es una persona. Un local con
veinte empleados detrás de un router comparte una sola dirección, y con un tope
bajo el primero que se equivoca deja al resto sin poder entrar.

**Contra ráfagas.** El limitador general mira un minuto entero, así que 600
pedidos en dos segundos lo pasan y saturan igual. El de ráfaga mira ventanas de
dos segundos: 60 pedidos por IP. Es la diferencia entre "usa mucho el sistema" y
"algo se soltó". Un cajero escaneando llega a diez o quince por segundo en el
peor caso, muy por debajo.

**Contra inyección.** Acá conviene ser preciso: **no hay ningún detector de
"código malicioso", y no lo hay a propósito.** Buscar palabras como `SELECT`,
`UNION` o `<script>` en lo que manda el usuario suena a defensa y es sobre todo
un generador de fallas raras — un producto llamado "Camisa O'Brien", una nota
que dice "poner \<b\>oferta\</b\>" o un apellido con comillas quedarían
rechazados sin explicación, mientras el atacante que sabe lo que hace pasa igual
con cualquier codificación.

Lo que realmente frena la inyección es estructural y ya está:

- Sequelize parametriza todas las consultas. Un valor con comillas viaja como
  valor y nunca como parte de la sentencia.
- Los controladores copian del body sólo campos de una lista blanca, así que no
  se puede escribir una columna que no corresponde.
- React escapa lo que renderiza, así que un `<script>` guardado en la base se
  muestra como texto.

Lo que sí hay en el borde son controles sin ambigüedad, que no tienen falsos
positivos porque nunca aparecen en tráfico legítimo: bytes nulos, URLs de más de
2 KB, más de 40 parámetros, `Content-Type` que no sea JSON ni multipart al
escribir, cuerpos de más de 1 MB, y las rutas que sólo piden los escáneres
(`/.env`, `/wp-login.php`, `/phpmyadmin`). Esas últimas devuelven 404 seco:
no protegen de un atacante decidido, pero sacan del log el ruido que tapa los
intentos que sí importan.

**Cabeceras.** La API devuelve JSON, así que su CSP puede ser cerrada del todo
(`default-src 'none'`): si algún día un navegador termina renderizando una
respuesta por un error de content-type, no va a ejecutar nada.

### Lo que Railway no da

Railway no tiene WAF ni reglas de IP en el edge, así que **todo esto corre en la
aplicación**. Consecuencias honestas:

- Una inundación grande llega igual al contenedor y le consume CPU antes de que
  el limitador la rechace. Para eso hace falta algo delante — Cloudflare gratis
  ya alcanza.
- La IP del cliente llega en `X-Forwarded-For`, que la pone el edge de Railway.
  Es confiable mientras haya **exactamente un proxy** delante y `trust proxy`
  esté en `1`. Si algún día agregás otro proxy hay que ajustar ese número o la
  lista de IPs pasa a ser decorativa.
- Los contadores viven en la base y no en memoria, para que con más de una
  réplica el tope real sea el configurado y no su múltiplo.

---

## Verificación

```bash
bash scripts/test-defensas.sh
```

26 comprobaciones: bloqueo por fallos, ráfagas, filtros de forma, CORS y la
restricción por IP. Las otras tres suites son `test-seguridad.sh`,
`test-planes.sh` y `test-fiado.sh`.

Al arrancar, el backend imprime el estado de cada defensa. El modo más común de
fallar en esto es silencioso — la variable quedó sin cargar, el panel siguió
abierto, nadie se enteró — y verlo en cada deploy es la forma más barata de que
no pase inadvertido.
