# Adaptador de despliegue del PANEL DE CONTROL

Estado: CUMPLIDO — el PANEL YA ES un producto instalable del catálogo (`panel-de-control@1.0.0`, docker-compose, imagen `ghcr.io/albra8/panel-de-control:1.0.0` fijada por digest). El contenido anterior se conserva como registro histórico.
Fecha: 2026-11-09 · Actualizado: 2025-12-05 (BLOQUE 5).

## Decisión


> **ACTUALIZADO (integración integral):** el PANEL **YA ES un producto instalable**
> del catálogo (`panel-de-control@1.0.0`, `docker-compose`, imagen
> `ghcr.io/albra8/panel-de-control:1.0.0` fijada por digest). Las secciones
> siguientes se conservan como registro histórico del diseño. El flujo vigente
> es: catálogo → INSTALL (UI o EEC) → `installContainerDeployment` → compose
> con digests en red `albra-agents` → healthcheck de Compose. Ver
> `docs/DEPLOYMENT-UNIFIED.md` y `docs/GITHUB-SOURCES.md`.

~~El PANEL DE CONTROL no debe añadirse todavía a `CATALOG` como producto instalable.~~ (histórico — superado, ver el aviso de arriba) El catálogo actual construye paquetes ALBRA con archivos de aplicación (`product.js`, manifiesto y recursos) y el contrato de despliegue existente de CRM/LEADS declara `kinds: ["local"]` con adaptador `windows-local`. El PANEL, en cambio, se entrega como una aplicación Next.js standalone en una imagen Docker, necesita un volumen persistente SQLite y requiere secretos de arranque.

Incluirlo ahora como si fuera otro proceso `product.js` produciría una entrada visible que el motor no puede desplegar correctamente.

## Evidencia inspeccionada

- `src/lib/albra/products/catalog.ts`: `PACKAGE_BUILDS` genera CRM y LEADS a partir de archivos UTF-8 y sus contratos.
- `src/lib/albra/package/format.ts`: el paquete ALBRA v1 incluye `payload.application[]` y `payload.deployment: { adapter, installStrategy }`; no define todavía un artefacto de imagen OCI ni su política de descarga.
- `PANEL-DE-CONTROL/Dockerfile`: construye Next.js standalone con Bun y Prisma.
- `PANEL-DE-CONTROL/compose.yaml`: requiere volumen persistente y secretos `EEC_OPERATOR_PASSWORD`, `EEC_SESSION_SECRET` y `EEC_API_TOKEN`.
- `deploy/docker-entrypoint.sh`: valida secretos, ejecuta `prisma db push --skip-generate` y arranca `server.js`.
- `src/app/api/health/route.ts`: health check valida conectividad SQLite y responde 503 si la base no está disponible.

## Contrato propuesto para el adaptador

Identificador provisional: `docker-compose`.

El adaptador debe implementar el mismo ciclo de vida que espera el motor ALBRA y devolver evidencia estructurada para cada operación:

| Operación | Comportamiento mínimo |
|---|---|
| PREFLIGHT | Verificar Docker Engine/Compose, arquitectura, espacio, puertos y permisos de volumen |
| INSTALL | Obtener artefacto aprobado, validar digest/firma, crear directorio de estado y secretos, iniciar servicio |
| STATUS | Consultar estado real del contenedor y mapearlo a estado ALBRA |
| HEALTH | Consultar healthcheck y validar respuesta HTTP |
| STOP / START / RESTART | Operar únicamente el servicio administrado |
| BACKUP | Copia consistente de SQLite y configuración no secreta; excluir secretos del backup exportable |
| RESTORE | Validar backup, detener servicio, restaurar datos y verificar health |
| UPDATE | Descargar versión aprobada, verificar digest, conservar backup y recrear servicio |
| ROLLBACK | Volver a digest anterior y restaurar datos compatibles |
| UNINSTALL | Detener y retirar contenedor; preservar datos salvo confirmación explícita de borrado |

## Metadatos mínimos del producto

El futuro contrato de producto debe declarar explícitamente:

- `productId: panel-de-control`
- versión semántica e identificador inmutable del artefacto OCI
- digest SHA-256 de la imagen (no confiar solo en tags)
- plataformas y arquitecturas realmente publicadas
- puertos configurables y política de exposición (por defecto, no publicar administración en interfaces públicas sin proxy/TLS)
- volumen persistente para SQLite
- variables secretas requeridas, generadas por el instalador y nunca incluidas en el paquete ni en logs
- healthcheck, tiempos de arranque y política de reinicio
- estrategia de backup, migración y rollback

## Seguridad y operación

1. No guardar secretos en `.env` versionado, manifiestos, logs ni paquetes.
2. Generar secretos criptográficamente aleatorios en el host y limitar permisos del archivo de entorno.
3. No exponer el puerto de administración a Internet por defecto. En VPS, exigir proxy inverso con TLS o túnel privado.
4. Descargar imágenes desde un registry permitido y verificar digest antes de ejecutar.
5. No usar `latest` como versión desplegable.
6. Aplicar límites de CPU/memoria y política de reinicio.
7. Verificar persistencia tras reinicio del contenedor y del host.
8. No borrar el volumen al desinstalar salvo operación separada y explícita.

## Criterios de aceptación

- [ ] El preflight detecta Docker/Compose ausente y entrega instrucciones sin modificar el host.
- [ ] Una instalación limpia en Linux y Windows con Docker crea el servicio y el volumen persistente.
- [ ] Los secretos se generan fuera del paquete y no aparecen en logs.
- [ ] El healthcheck pasa solo cuando la aplicación y SQLite responden.
- [ ] Reiniciar contenedor y host conserva los datos.
- [ ] STOP/START/RESTART/STATUS/HEALTH operan sobre la instancia correcta.
- [ ] Backup/restore se prueba con datos reales.
- [ ] Update/rollback valida digest y compatibilidad de esquema.
- [ ] Un VPS no queda expuesto públicamente sin TLS y autenticación.
- [ ] El producto solo se incorpora a `CATALOG` cuando este adaptador y sus pruebas estén integrados.

## Avance de implementación (2026-11-09)

Se añadió `src/lib/albra/adapters/docker-compose.ts` y se exportó desde `adapters/index.ts`.

Capacidades implementadas en esta primera pieza:
- Preflight de solo lectura para Docker Engine y Docker Compose v2.
- Ejecución sin shell mediante `execFile` y lista de argumentos controlada.
- Validación del nombre de proyecto Compose.
- Restricción del archivo Compose al directorio administrado del producto.
- Acciones iniciales `up`, `stop`, `start`, `restart`, `ps` y `pull`.
- No existe acción `down` ni borrado de volúmenes; la desinstalación requiere una política explícita de datos.
- Validación asíncrona de directorio real, archivo Compose existente y tipo de archivo.
- Resolución de rutas reales para bloquear symlinks que escapen del directorio administrado.
- `up` ya no elimina contenedores huérfanos implícitamente (`--remove-orphans` retirado).

**Límite importante:** este driver está aislado y exportado, pero todavía NO está conectado al flujo `preflight()` / `runInstall()` del motor. No se debe mostrar el PANEL como instalable todavía. Tampoco se ha ejecutado una compilación ni pruebas de integración en un host con Docker.

## Próximo orden de implementación

1. Conectar `dockerComposePreflight()` al preflight de productos que declaren adaptador Docker.
2. Extender el instalador para ejecutar `up` y esperar healthcheck, manteniendo registro y rollback transaccionales.
3. Extender el formato de paquete para referenciar artefactos OCI por digest, conservando compatibilidad con paquetes actuales.
4. Añadir pruebas de contrato, seguridad, persistencia y rollback.
5. Definir ciclo de vida con backup/restore y desinstalación que preserve datos por defecto.
6. Solo entonces registrar `panel-de-control` en `PACKAGE_BUILDS` y `CATALOG`.
7. Conectar el adaptador HTTP EEC del PANEL con las rutas reales del INSTALADOR y ejecutar piloto E2E local y VPS.

## Bloqueo conocido

El health endpoint del PANEL comprueba SQLite, pero el endpoint actual no está autenticado. Esto puede ser aceptable para un healthcheck local limitado a loopback, pero antes de publicar el servicio detrás de un proxy debe revisarse la política de exposición y evitar que el endpoint revele información operacional innecesaria.
