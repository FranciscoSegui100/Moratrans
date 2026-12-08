import { query } from '../../../config/db';
import { sendText, sendButtons, sendList } from '../graphApi';
import { setSesion } from '../session.store';
import { escalarAAsesor } from './asesor.flow';
import { opcionesMetodoPago } from './pago.flow';
import { ETIQUETAS_MEDIO_PAGO } from './pedidoCatalogo.flow';
import { obtenerOCrearCliente, necesitaNombre, ultimaDireccionCliente } from '../../../services/clientes.service';
import { manejarRespuestaInvalida } from '../estados';
import type { MensajeEntrante } from '../messageRouter';
import type { Sesion } from '../session.store';

/**
 * Formulario obligatorio antes de hablar con un asesor (pedido del dueño):
 * el cliente no pasa a una persona hasta completar todos los datos, así el
 * asesor solo tiene que cotizar y cerrar, sin volver a preguntar nada.
 *
 * Se entra por dos lados:
 *  - "Hablar con asesor" (botón o escribir "asesor"): primero pregunta sobre
 *    qué es la consulta (iniciarConsultaAsesor).
 *  - "Otros servicios" -> un rubro: arranca directo el formulario de ese
 *    rubro (iniciarFormularioServicio).
 *
 * Pasos de un servicio (mismas preguntas para todos los rubros):
 *   nombre (si no lo tenemos) -> detalle -> fecha -> dirección -> medio de pago -> resumen + asesor.
 * "Otra consulta" (reclamos, pagos, otro tema):
 *   nombre (si no lo tenemos) -> consulta escrita -> resumen + asesor.
 * "Contenedores" no pasa por acá: lo resuelve el bot solo con la cotización
 * de siempre (ver messageRouter.ts).
 */

/** Rubros del catálogo de WhatsApp, en el mismo orden en que figuran ahí. */
export const OTROS_SERVICIOS = [
  { id: 'opt_serv_maquinaria_vial', title: '🚜 Maquinaria vial' },
  { id: 'opt_serv_maquinaria_agricola', title: '🌾 Maquinaria agrícola' },
  { id: 'opt_serv_safe_box', title: '🔒 Safe box' },
  { id: 'opt_serv_camiones', title: '🚛 Camiones' },
  { id: 'opt_serv_contenedores', title: '📦 Contenedores' },
  { id: 'opt_serv_aridos', title: '🪨 Áridos' },
];

const ID_OTRA_CONSULTA = 'consulta_otra';
const FLUJO = 'consulta_asesor';

/** Flujos que ya son un formulario para el asesor: ahí "asesor" no se bloquea igual que en el resto (ver messageRouter.ts). */
export const FLUJOS_FORMULARIO_ASESOR = [FLUJO, 'pedido_catalogo'];

/** "Hablar con asesor": antes de pasarlo, pregunta sobre qué es la consulta. */
export async function iniciarConsultaAsesor(m: MensajeEntrante, _sesion: Sesion): Promise<void> {
  const to = m.from;
  await sendList(
    to,
    '🙋 Hablar con un asesor',
    'Para que un asesor te atienda rápido, primero te pido algunos datos. Vas a tener que completarlos todos antes de pasarte con una persona.\n\n' +
      '¿Sobre qué es tu consulta?',
    'Ver opciones',
    [
      ...OTROS_SERVICIOS.map((s) =>
        s.id === 'opt_serv_contenedores' ? { ...s, description: 'Alquiler de contenedor — te cotizo al instante' } : s,
      ),
      { id: ID_OTRA_CONSULTA, title: '💬 Otra consulta', description: 'Reclamos, pagos u otro tema' },
    ],
  );
  await setSesion({ telefono: to, flujo: FLUJO, paso: 'rubro', contexto: {} });
}

/** Arranca el formulario de un rubro de "Otros servicios" (no contenedores). */
export async function iniciarFormularioServicio(to: string, rubro: string): Promise<void> {
  const base: Sesion = { telefono: to, flujo: FLUJO, paso: null, contexto: { tipo: 'servicio', rubro } };
  await sendText(
    to,
    `📋 Para que un asesor te cotice *${rubro}* necesito algunos datos. Completalos todos y te paso con él con el pedido listo.`,
  );
  if (await necesitaNombre(to)) return pedirNombre(to, base);
  await pedirDetalle(to, base);
}

async function iniciarOtraConsulta(to: string): Promise<void> {
  const base: Sesion = { telefono: to, flujo: FLUJO, paso: null, contexto: { tipo: 'otra' } };
  if (await necesitaNombre(to)) return pedirNombre(to, base);
  await pedirConsulta(to, base);
}

export async function handleConsultaAsesor(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  switch (sesion.paso) {
    case 'rubro':
      return manejarRubro(m);
    case 'nombre':
      return manejarNombre(m, sesion);
    case 'detalle':
      return manejarDetalle(m, sesion);
    case 'fecha':
      return manejarFecha(m, sesion);
    case 'direccion_eleccion':
      return manejarEleccionDireccion(m, sesion);
    case 'direccion':
      return manejarDireccion(m, sesion);
    case 'pago':
      return manejarPago(m, sesion);
    case 'consulta':
      return manejarConsulta(m, sesion);
  }
}

/**
 * Paso "rubro". Los rubros de servicio y "Contenedores" los intercepta antes
 * messageRouter.ts (son los mismos ids que el menú "Otros servicios"), así
 * que acá solo queda "Otra consulta".
 */
async function manejarRubro(m: MensajeEntrante): Promise<void> {
  if (m.seleccionId === ID_OTRA_CONSULTA) return iniciarOtraConsulta(m.from);
  await manejarRespuestaInvalida(m, 'Elegí una opción de la lista de arriba 👆 para que sepamos sobre qué es tu consulta.');
}

function textoValido(m: MensajeEntrante, minimo: number): string | null {
  const t = (m.texto ?? '').trim();
  return m.tipo === 'text' && t.length >= minimo ? t : null;
}

async function pedirNombre(to: string, sesion: Sesion): Promise<void> {
  await sendText(to, '🙋 Contame tu *nombre y apellido*, así el asesor te identifica.');
  await setSesion({ ...sesion, paso: 'nombre' });
}

async function manejarNombre(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  const nombre = textoValido(m, 2);
  if (!nombre) {
    await manejarRespuestaInvalida(m, '🙋 Decime tu *nombre y apellido*, así el asesor te identifica.');
    return;
  }
  await obtenerOCrearCliente(m.from, nombre);
  if (sesion.contexto.tipo === 'otra') return pedirConsulta(m.from, sesion);
  await pedirDetalle(m.from, sesion);
}

async function pedirDetalle(to: string, sesion: Sesion): Promise<void> {
  await sendText(to, '📝 ¿Qué necesitás? Contame tipo, cantidad, medidas o cualquier detalle que sirva para cotizarte.');
  await setSesion({ ...sesion, paso: 'detalle' });
}

async function manejarDetalle(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  const detalle = textoValido(m, 3);
  if (!detalle) {
    await manejarRespuestaInvalida(m, '📝 Contame con un poco más de detalle qué necesitás (tipo, cantidad, medidas…).');
    return;
  }
  await sendText(m.from, '📅 ¿Para qué fecha lo necesitás? (por ejemplo: _mañana_, _lunes 15_, _lo antes posible_)');
  await setSesion({ ...sesion, paso: 'fecha', contexto: { ...sesion.contexto, detalle } });
}

async function manejarFecha(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  const fecha = textoValido(m, 2);
  if (!fecha) {
    await manejarRespuestaInvalida(m, '📅 Decime para qué fecha lo necesitás (por ejemplo: _mañana_ o _lunes 15_).');
    return;
  }
  await pedirDireccion(m.from, { ...sesion, contexto: { ...sesion.contexto, fecha } });
}

/** Si ya hay una dirección de un pedido anterior, se ofrece como atajo (mismo criterio que pedidoCatalogo.flow.ts). */
async function pedirDireccion(to: string, sesion: Sesion): Promise<void> {
  const anterior = await ultimaDireccionCliente(to);
  if (anterior) {
    await sendButtons(to, `📍 ¿Dónde lo necesitás? Tenemos esta dirección de un pedido anterior:\n*${anterior}*`, [
      { id: 'direccion_misma', title: '✅ Esa misma' },
      { id: 'direccion_otra', title: '📍 Otra dirección' },
    ]);
    await setSesion({ ...sesion, paso: 'direccion_eleccion', contexto: { ...sesion.contexto, direccionAnterior: anterior } });
    return;
  }
  await sendText(to, '📍 ¿En qué dirección lo necesitás? (calle, número y localidad)');
  await setSesion({ ...sesion, paso: 'direccion' });
}

async function manejarEleccionDireccion(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  if (m.seleccionId === 'direccion_misma') {
    return pedirMedioPago(m.from, { ...sesion, contexto: { ...sesion.contexto, direccion: sesion.contexto.direccionAnterior } });
  }
  if (m.seleccionId === 'direccion_otra') {
    await sendText(m.from, '📍 Decime la dirección completa (calle, número y localidad).');
    await setSesion({ ...sesion, paso: 'direccion' });
    return;
  }
  await manejarRespuestaInvalida(m, 'Elegí "✅ Esa misma" o "📍 Otra dirección".');
}

async function manejarDireccion(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  const direccion = textoValido(m, 4);
  if (!direccion) {
    await manejarRespuestaInvalida(m, '📍 Decime la dirección completa (calle, número y localidad).');
    return;
  }
  await pedirMedioPago(m.from, { ...sesion, contexto: { ...sesion.contexto, direccion } });
}

async function pedirMedioPago(to: string, sesion: Sesion): Promise<void> {
  await sendButtons(to, '💳 ¿Cómo preferís pagar?', await opcionesMetodoPago(to));
  await setSesion({ ...sesion, paso: 'pago' });
}

async function manejarPago(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  const medioPago = m.seleccionId ? ETIQUETAS_MEDIO_PAGO[m.seleccionId] : undefined;
  if (!medioPago) {
    await manejarRespuestaInvalida(m, 'Por favor, elegí una de las opciones que te mostramos arriba. 👆');
    return;
  }
  const { rubro, detalle, fecha, direccion } = sesion.contexto as Record<string, string>;
  await cerrarConResumen(
    m.from,
    sesion,
    [`Servicio: ${rubro}`, `Detalle: ${detalle}`, `Fecha: ${fecha}`, `Dirección: ${direccion}`, `Medio de pago: ${medioPago}`],
    `${m.from} pidió cotización de "${rubro}" — datos completos en la conversación`,
  );
}

async function pedirConsulta(to: string, sesion: Sesion): Promise<void> {
  await sendText(to, '💬 Escribí tu consulta en un solo mensaje, con todo el detalle que puedas, así el asesor ya la tiene clara.');
  await setSesion({ ...sesion, paso: 'consulta' });
}

async function manejarConsulta(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  const consulta = textoValido(m, 5);
  if (!consulta) {
    await manejarRespuestaInvalida(m, '💬 Escribí tu consulta con un poco más de detalle.');
    return;
  }
  await cerrarConResumen(m.from, sesion, [`Consulta: ${consulta}`], `${m.from} dejó una consulta — detalle en la conversación`);
}

/**
 * Manda el resumen como mensaje normal (sendText lo deja logueado en
 * mensajes_chat, así el asesor lo ve en el hilo de Conversaciones) y escala.
 */
async function cerrarConResumen(to: string, sesion: Sesion, lineas: string[], motivo: string): Promise<void> {
  const [cliente] = await query<{ nombre: string }>('SELECT nombre FROM clientes WHERE telefono = $1', [to]);
  await sendText(to, ['🧾 *Resumen de tu consulta*', `Cliente: ${cliente?.nombre ?? 'Sin nombre'}`, ...lineas].join('\n'));
  await escalarAAsesor(to, sesion, motivo);
}

/**
 * Cliente que escribe "asesor" con otro flujo a medias: tiene que terminarlo
 * primero (o salir con "menú"). No cuenta como respuesta inválida a propósito:
 * si contara, al tercer "asesor" le aparecería el botón de escalar directo y
 * se salteaba el formulario.
 */
export async function pedirTerminarPrimero(to: string): Promise<void> {
  await sendText(
    to,
    '✋ Para pasarte con un asesor primero tenés que terminar lo que estás haciendo: respondé la pregunta de arriba 👆. ' +
      'Así le llega toda la información y te atiende más rápido.\n\n' +
      'Si preferís cancelar y empezar de nuevo, escribí *menú*.',
  );
}

