# EVIDENCIA E2E — Despliegue unificado INSTALADOR → PANEL → AGENTE

> **Ambiente de origen de esta evidencia:** sandbox Linux sin Docker Engine.
> Todo lo que este entorno permitió ejecutar está documentado abajo con su
> salida real. Todo lo que NO pudo ejecutarse se lista explícitamente con el
> motivo técnico y el protocolo exacto para reproducirlo en un host con Docker.
> **Nada de este documento declara éxito no verificado.**

Fecha de última actualización: 2025-12-05 (rama `main`, commit del BLOQUE 1).

---

## 1. Ejecutado en el sandbox (salidas reales)

### 1.1 `bash deploy/unified-up.sh` hasta la frontera de Docker

Ejecución real del script desde la raíz del repo. El script pasa el paso 1 y
termina con `exit 1` en el paso 2 porque el sandbox no tiene Docker Engine —
comportamiento esperado y fail-closed:

```
═══ 1/10 Requisitos del equipo ═══
  ✔ curl y espacio en disco (6286 MB libres)

═══ 2/10 Docker Engine y Compose v2 ═══
  ✘ Docker no está instalado — instala Docker Desktop/Engine y reintenta
SCRIPT EXIT: 1
```

### 1.2 Verificación de las imágenes en ghcr.io (API del registry, sin Docker)

Ambas imágenes del catálogo existen, son **públicas** (descarga anónima de
token + manifest OK, HTTP 200) y resuelven a digest sha256. El catálogo del
INSTALADOR referencia exactamente estos tags:

- `src/lib/albra/products/catalog.ts:627-629` → `ghcr.io/albra8/chismoso:1.5.0`
  (servicios app, scheduler y backup + `redis:7.4` para el servicio redis)
- `src/lib/albra/products/catalog.ts:656` → `ghcr.io/albra8/panel-de-control:1.0.0`

| Imagen | HTTP manifest | docker-content-digest | mediaType | plataforma |
|---|---|---|---|---|
| `ghcr.io/albra8/panel-de-control:1.0.0` | 200 | `sha256:b3f23dcc34110ddef0c59f8afd4bc6ec86e577c12173baeb9ff7d8d80ad6ac65` | `application/vnd.oci.image.manifest.v1+json` | linux/amd64 |
| `ghcr.io/albra8/chismoso:1.5.0` | 200 | `sha256:a0531e0ce50c575caeb64016e8d9169d5bbc58163118475f5dce60253fbc9b28` | `application/vnd.oci.image.manifest.v1+json` | linux/amd64 |

Nota (relevante para la adaptación arm64): ambos manifests publicados son de
una sola plataforma `linux/amd64`. El Dockerfile del INSTALADOR ya quedó
preparado para `TARGETARCH` (BLOQUE 4); las imágenes del PANEL y del agente
deberán re-publicarse en multi-arch desde sus repos cuando se requiera arm64.

Comandos reproducibles (host cualquiera, solo `curl`):

```bash
TOKEN=$(curl -s "https://ghcr.io/token?scope=repository:albra8/panel-de-control:pull" \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
curl -sI -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.oci.image.index.v1+json,application/vnd.oci.image.manifest.v1+json" \
  "https://ghcr.io/v2/albra8/panel-de-control/manifests/1.0.0" \
  | grep -i docker-content-digest

TOKEN=$(curl -s "https://ghcr.io/token?scope=repository:albra8/chismoso:pull" \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
curl -sI -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.oci.image.index.v1+json,application/vnd.oci.image.manifest.v1+json" \
  "https://ghcr.io/v2/albra8/chismoso/manifests/1.5.0" \
  | grep -i docker-content-digest
```

### 1.3 Suite de pruebas automatizadas (sin Docker real)

`bun test` — 65 tests / 9 archivos, **65 pass / 0 fail**:

- `container-deploy.test.ts` — pinning de digest, materialización de compose,
  espera de salud con runner inyectado.
- `contracts/docker-compose.test.ts` — descriptor estricto: paths inmutables,
  rechazo de tags móviles, red privada única.
- `adapters/docker-compose.test.ts` — normalización de `compose ps`, plan de
  instalación de Docker.
- `container-lifecycle.test.ts` — ciclo de vida START/STOP/STATUS con runner.
- `docker-env.test.ts` — generación de `.env` con secretos únicos y permisos.
- `ops.test.ts` — contrato EEC: ventana temporal (REQUEST_EXPIRED),
  anti-replay durable por nonce (NONCE_REPLAYED + purga) e idempotencia
  durable por requestId (reintento no re-ejecuta; el fallo también es
  idempotente).
- `installer.test.ts` — instalación transaccional: ROLLBACK (START fallido →
  staging eliminado + registro limpio), puerta de acceso fail-closed,
  paquete corrupto rechazado en VERIFY y camino feliz con commit.
- `uninstaller.test.ts` — desinstalación KEEP/EXPORT/DELETE con efectos
  reales en disco y fail-closed PRODUCT_NOT_INSTALLED.
- `package/format.test.ts` — verifyPackage: rechazo por hash de archivo,
  payloadHash, packageHash, firma HMAC inválida/reciclada/ajena, paths con
  traversal y cadena Ed25519 completa (identidad → confianza → revocación).

---

## 2. NO ejecutado en el sandbox (motivo técnico)

| Verificación pedida | Estado | Motivo |
|---|---|---|
| Pasos 3-10 de `unified-up.sh` (INSTALADOR arriba, INSTALL PANEL, INSTALL agente, salud) | **NO ejecutado** | Sin Docker Engine |
| PANEL sano en `:3900` (`/api/health`) | **NO ejecutado** | Sin Docker Engine |
| chismoso STATUS/HEALTH reales | **NO ejecutado** | Sin Docker Engine |
| Reinicio del host con persistencia de datos | **NO ejecutado** | Sin Docker Engine ni host reiniciable |
| `down` / `down -v` | **NO ejecutado** | Sin Docker Engine |

Motivo técnico verificado: el sandbox corre con **cero capabilities**
(`/proc/self/status` → `CapEff: 0000000000000000`), sin acceso root, sin
`/var/run/docker.sock` y sin posibilidad de instalar paquetes (dpkg bloqueado).
Ni `dockerd`, ni podman, ni nerdctl están disponibles. El intento real de
instalación de Docker falló con `Permission denied`.

**Regla del proyecto:** no se marca NADA como probado si no corrió contra el
motor real. Los pasos 3-10 se certifican exclusivamente en el host físico.

---

## 3. Protocolo de certificación E2E para el host real (Linux + Docker)

Ejecutar en orden y guardar la salida completa; si un paso falla, corregir y
repetir hasta pasar limpio ANTES de avanzar:

```bash
# 0) Host limpio con Docker Engine + Compose v2
docker version && docker compose version

# 1) Despliegue unificado completo (10 pasos)
bash deploy/unified-up.sh
# Esperado: pasos 1..10 ✔ y "DESPLIEGUE COMPLETADO".

# 2) Salud de los tres componentes
curl -fsS http://127.0.0.1:3000/api/system           # INSTALADOR
curl -fsS http://127.0.0.1:3900/api/health           # PANEL
# chismoso: STATUS/HEALTH vía contrato EEC (el script ya lo imprime en el paso 9)

# 3) Digests publicados (con Docker instalado, refuerzo de la sección 1.2)
docker manifest inspect ghcr.io/albra8/panel-de-control:1.0.0 >/dev/null && echo PANEL-OK
docker manifest inspect ghcr.io/albra8/chismoso:1.5.0 >/dev/null && echo CHISMOSO-OK

# 4) PERSISTENCIA: reinicio del host
sudo reboot
# Tras arrancar:
docker ps --format 'table {{.Names}}\t{{.Status}}'   # albra-panel y chismoso running
curl -fsS http://127.0.0.1:3900/api/health           # PANEL con datos previos intactos
# Comprobar datos: login en el PANEL → los registros anteriores siguen presentes.

# 5) TEARDOWN conservando datos
bash deploy/unified-down.sh || docker compose -f deploy/instalador-compose.yml down

# 6) TEARDOWN con borrado de volúmenes (destructivo, solo al final)
docker compose -f deploy/instalador-compose.yml down -v
```

Criterio de aceptación: los 10 pasos limpios, los tres endpoints en 200,
datos intactos tras reinicio, y `down -v` eliminando contenedores+redes+volúmenes.

---

## 4. Registro de certificaciones en host real

| Fecha | Host | Commits | Pasos 3-10 | Persistencia | down/down -v | Evidencia |
|---|---|---|---|---|---|---|
| — | pendiente | `main` | ⬜ | ⬜ | ⬜ | pegar salidas aquí |
