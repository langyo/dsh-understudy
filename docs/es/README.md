<p align="center"><img src="https://raw.githubusercontent.com/celestia-island/celestia-island.github.io/main/res/logos/celestia.webp" alt="dsh-understudy" width="180"/></p>
<h1 align="center">dsh-understudy</h1>
<div align="center"><strong>Una política de agotamiento de plan para las conversaciones de DeepSeek Harness: pasar a otro modelo, o esperar a que la ventana del plan vuelva.</strong></div>
<p align="center">
  <a href="../../LICENSE"><img alt="License: SySL-1.0" src="https://img.shields.io/badge/License-SySL--1.0-4c1"></a>
  <a href="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/langyo/dsh-understudy/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/dsh-understudy"><img alt="npm" src="https://img.shields.io/npm/v/dsh-understudy"></a>
</p>
<p align="center"><a href="../../README.md">English</a> · [简体中文](../zh-Hans/README.md) · [繁體中文](../zh-Hant/README.md) · [日本語](../ja/README.md) · [한국어](../ko/README.md) · [Français](../fr/README.md) · <strong>Español</strong> · [Русский](../ru/README.md) · [العربية](../ar/README.md)</p>

`dsh-understudy` es un plugin para el perfil web de [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`). Vigila la ventana de cuota de un plan de programación (coding plan) y decide, para cada conversación, qué pasa cuando esa ventana se agota: deslizarse por un carril de respaldo reordenable hacia un modelo de pago por uso, o estacionar la conversación hasta que el plan se reinicie. En cualquier caso, una conversación que abandonó su modelo de plan vuelve a él por sí sola en cuanto el plan se recupera.

Es el nuevo hogar de la política de agotamiento de plan que hoy se distribuye dentro de `dsh-mobile-upgrade`; una vez completada la separación, ese plugin llevará solo correcciones de la interfaz móvil. La política se portó aquí en TypeScript sin cambio de comportamiento, y el trabajo nuevo empieza encima de ella.

## Lo que se entrega

- **Política de agotamiento de plan** — un solo ajuste decide qué hace cada conversación (sesión principal y subagente por igual) cuando el plan se agota. El manejo se deriva del carril vigente, no de un segundo ajuste: un carril con rutas **degrada** a lo largo de él (reordenable arrastrando), un carril vacío **pone en pausa** hasta que el plan vigilado se reinicia — un carril vacío todo el día espera todo el día. El estado del plan se lee de las ventanas coding-plan del cost-meter; sus otras superficies de cuota (saldo, cuota go, saldo personalizado, cuota de gateway) no se consultan.
- **Regreso automático** — una conversación degradada a un modelo de pago por uso vuelve al modelo con el que empezó dentro de un patrullaje después de que el plan se recupera. La elección queda registrada en la sesión y sobrevive a un reinicio. El regreso es gradual: cada patrullaje libera como máximo `wakeBatch` conversaciones, para que un plan recuperado no reciba una ráfaga.
- **Perfiles programados** — perfiles con nombre y ventanas horarias (`21:00-07:00`, cruzando la medianoche; una ventana cuyo inicio iguala su fin es **todo el día**, y un fin de `24:00` es el último minuto del día) se turnan para dirigir el carril; el último añadido gana, y al carril de un perfil le sigue la parte del carril de todo el día que no cubre. Un perfil puede llevar además dos condiciones opcionales: `modelClasses` (se aplica solo mientras el modelo actual de la conversación coincide con alguno — el proveedor igual, o el nombre del modelo o de `provider/model` empezando por la clase, sin distinguir mayúsculas; vacío = todos los modelos) y `buckets` (la lista de ventanas `provider:window` vigiladas mientras el perfil está vigente, en lugar de la lista global; vacío = hereda la lista global `conversationModeBuckets`). Cruzar un límite entre periodos recalcula una vez las conversaciones inactivas: la que espera el plan se libera cuando el nuevo periodo tiene carril, una degradada vuelve a su modelo de plan y se estaciona cuando el carril se vacía, y una con un turno en vuelo se deja para su próximo turno.
- **Página de carril de respaldo** (Plugins → Fallback lane → Settings) — el ajuste de la política, el modo de manejo derivado (estado de solo lectura: un carril vacío espera, un carril con rutas degrada), el carril, las pestañas y el editor de perfiles, y el estado actual: cada conversación que sigue en un modelo de pago por uso (título, ruta original → ruta actual, cuánto lleva degradada), la cola de espera, una restauración manual de la cantidad elegida o de todas, y un wake para las conversaciones anómalas.
- **Recuperación tras reinicio** — un carril rápido materializa las conversaciones más recientes tras un reinicio y las entrega a la política, mientras un barrido acotado de los registros persistidos adopta los episodios de degradación que el reinicio dejó huérfanos.
- **Entradas de modelo de respaldo** (el menú de modelos junto al compositor) — tres entradas bajo la entrada de equipo de agentes: un interruptor de «usar el modelo de respaldo» que degrada esta sesión ahora mismo o la devuelve ahora mismo, en cualquier momento, y una fila de modelo cuyo rótulo se voltea con ese interruptor — nombra el modelo de respaldo mientras nada esté degradado y el modelo original en cuanto hay uno — abriendo la misma lista de modelos que el menú «más modelos» del anfitrión. La fila que editas siempre es el lado que NO está en efecto, así que elegir un modelo nunca molesta al que está corriendo, y un cambio sobrevive al reinicio mediante los registros de la sesión. Una tercera fila a su lado — la tecla de reproducción de auto-continuación — encola un «continúa» cuando la sesión está inactiva y se oculta mientras corre; usa las mismas palabras del plugin de auto-continuación, por la misma ruta de mensaje en cola.
- **Brazo DS Bot** (una barra de modelo bajo el compositor de DS Bot) — DS Bot oculta el menú de modelos del anfitrión, así que en sus páginas el mismo interruptor, la misma fila de valor y la misma tecla de reproducción van en una barra compacta bajo la tarjeta de entrada: el modelo en curso con su estado (plan / degradado / esperando reinicio), el interruptor「usar el modelo de respaldo», la fila respaldo／original que abre la lista de modelos del anfitrión, y la tecla continuar. Las mismas dos escrituras que las filas del menú, nada más; el modelo propio de un Bot se sigue cambiando en su panel de detalles. Las demás páginas quedan intactas (la barra no dibuja nada ahí).
- **Límites de tasa corrientes** tienen su propio retroceso — los fallos consecutivos duplican el retraso hasta un minuto, y un turno sano lo borra — para que una tormenta sostenida se frene sola en lugar de golpear a ritmo fijo.
- La página se dibuja con el kit de UI propio del Host (`@deepseek-ai/dsh-client-ui-primitives`), para que concuerde con la página del complemento en la que vive; sin ese kit recurre a controles nativos equivalentes.

## Inicio rápido

Instala el plugin desde npm (esto también trae el bundle del cliente y el manifiesto de parches que carga el Host):

```sh

dsh plugin --profile web add dsh-understudy

```

Reinicie `dsh web` y abra Plugins → Fallback lane → Settings.

## Estado

- **Hecho.** La política, sus herramientas de operación (wake, revive, archive, unarchive, rename, brief) y su página de ajustes, portados desde `dsh-mobile-upgrade` en `01926ec`. En el primer arranque se importan los ajustes que hizo allí y la política de ese plugin se apaga. La detección del modo desde el carril vigente y el recálculo al cambiar de horario están hechos.
- **Pendiente.** Nada por ahora.

## Documentación

- [English](../../README.md)
- [简体中文](../zh-Hans/README.md)
- [繁體中文](../zh-Hant/README.md)
- [日本語](../ja/README.md)
- [한국어](../ko/README.md)
- [Français](../fr/README.md)
- [Русский](../ru/README.md)
- [العربية](../ar/README.md)

## Desarrollo

```sh
npm ci
npm run check
```

`npm run check` ejecuta cuatro compuertas en orden: las comprobaciones del manifiesto (`scripts/check_manifest.py`), las comprobaciones de las fuentes (`scripts/check_sources.ts`, que lee el AST de TypeScript en vez de buscar texto), la compuerta de reconstrucción y comparación (`scripts/check_build.py`, que también comprueba tipos: el `dist/` comprometido debe igualar lo que compilan las fuentes, byte a byte) y las suites de pruebas (`tests/smoke.ts` ejecuta ambas mitades tal como las carga el Host; `tests/engine.ts` conduce el motor contra un reloj y un Host falsos; `tests/client-pins.ts` ejecuta las funciones reales de la página de ajustes recortadas de las fuentes; `tests/legacy-takeover.ts` conduce la toma de control de ajustes contra una cara de settings falsa). Nada en `check` reescribe `dist/`: tras cambiar una fuente, ejecute `npm run build` y comprometa su salida. Se requiere Node 24 o más nuevo: las pruebas son TypeScript y corren sobre el despelado de tipos de Node. Los scripts de este repositorio son Python 3 o TypeScript; los archivos `.js` aparecen solo bajo `dist/`, como artefactos de build.

## Configuración

| Clave | Predeterminado | Significado |
|---|---|---|
| `conversationModeEnabled` | `true` | El interruptor de la política |
| `conversationModeLane` | dos rutas GLM y DeepSeek | El carril de todo el día, una `provider/model[/effort]` por línea; puede estar vacío — un carril vacío (o vacío dentro de la ventana de un perfil) significa esperar el plan |
| `conversationModeProfiles` | vacío | JSON `[{ name, windows[], lane, modelClasses[], buckets[] }]`; gana el último perfil añadido cuya ventana coincida (y cuyas `modelClasses`, cuando están puestas, admitan el modelo actual de la conversación). Una ventana con inicio y fin iguales es todo el día; un fin de `24:00` es el último minuto del día. Las `modelClasses` coinciden por proveedor igual o por nombre de modelo / `provider/model` que empiece por la clase (sin distinguir mayúsculas); vacío = todos los modelos. Los `buckets` son las ventanas `provider:window` vigiladas mientras el perfil está vigente; vacío = la lista global `conversationModeBuckets` |
| `conversationModeBuckets` | `zai:fiveHour` | Las ventanas de plan vigiladas, una `provider:window` por línea |
| `conversationModeWakeBatch` | `1` | Conversaciones liberadas por patrullaje (1–20) |
| `conversationModeWakeIntervalMs` | `4000` | Pausa entre patrullajes (250–600000 ms) |
| `conversationModeResumeText` | vacío | El texto enviado para reanudar una conversación estacionada; vacío usa la redacción integrada |
| `conversationModeBootFastLane` | `true` | Materializar primero las conversaciones recientes tras un reinicio |
| `conversationModeReviveWindowMin` | `720` | Minutos tras un reinicio durante los cuales una conversación cuenta como activa antes de él |

Un perfil que aún tiene `dsh-mobile-upgrade` instalado: en el arranque que no encuentra ninguna clave de política en la fila de este plugin (su primero en ese perfil), este plugin importa las claves de política que usted puso allí, y en cada arranque apaga la política de ese plugin, porque dos motores sobre un perfil degradarían y liberarían las mismas conversaciones dos veces. La importación ocurre una vez: desde entonces, una clave borrada aquí sigue borrada. Una importación fallida deja el plugin viejo funcionando y se informa. Hágalo antes de subir `dsh-mobile-upgrade` a una versión sin la política — cuando ese plugin quite las claves de su esquema, el Host ya no las muestra y no queda nada que importar. `GET /plugins/dsh-understudy/conversation-mode/state` informa bajo `legacyTakeover` lo que hizo el último arranque.

## Licencia

Se distribuye bajo la [Synthetic Source License 1.0](../../LICENSE) (SySL-1.0).

> NOTICE: This software includes code generated by artificial intelligence. See the LICENSE file for the Synthetic Source License terms, including model disclosure requirements.

## El nombre

Una understudy es la suplente del teatro: cuando la protagonista no puede seguir, la suplente sale a escena, y devuelve el papel en cuanto la titular regresa. Esa es toda la política en una palabra — un modelo de respaldo sostiene la conversación mientras el modelo del plan no está disponible, y la devuelve cuando el plan se recupera.