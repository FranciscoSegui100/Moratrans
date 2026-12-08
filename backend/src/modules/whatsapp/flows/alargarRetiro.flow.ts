import { query } from '../../../config/db';
import { sendText, sendButtons, sendList, downloadMedia } from '../graphApi';
import { clearSesion, setSesion } from '../session.store';
import { emitAlerta, emitRecursoActualizado } from '../../../config/socket';
import { encrypt, encryptBuffer } from '../../../services/crypto.service';
import { subirArchivo, detectarExtensionSegura } from '../../../services/storage.service';
import { adjuntarAUltimoMensaje } from '../chatLog.service';
import { contenedoresDelCliente, ContenedorCliente } from '../../../services/contenedorCliente.service';
import { datosBancarios, tieneCuentaCorrienteAprobada } from './pago.flow';
import { manejarRespuestaInvalida } from '../estados';
import { escalarAAsesor, derivarSinSalida } from './asesor.flow';
import { DIAS_ALARGUE, DIAS_ALQUILER_ANTES_RETIRO, PORCENTAJE_ALARGUE } from '../../../config/bot.config';
import { formatearFechaCorta } from '../../../services/diasHabiles.service';
import { cancelarRetiroAutomatico } from '../../../services/retiroAutomatico.service';
import type { MensajeEntrante } from '../messageRouter';
import type { Sesion } from '../session.store';

/**
 * "Alargar retiro": un cliente que ya tiene un contenedor entregado suma 5
 * días más al vencimiento por el 50% de la tarifa vigente de su zona. Un
 * cliente con cuenta corriente aprobada se confirma solo (sin comprobante ni
 * validación de un operador: se aplica el vencimiento nuevo al toque y se
 * suma a su deuda, ver registrarAlargueCC); el resto sigue el circuito
 * normal de comprobante + validación (ver POST /api/pagos/:id/validar).
 * Solo se puede pedir UNA vez por ciclo (desde la última entrega/recambio
 * del contenedor); si el cliente quiere más, se deriva a un asesor en vez de
 * dejarlo repetir.
 */
export async function handleAlargarRetiro(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  const to = m.from;

  if (sesion.paso === 'elegir_contenedor_alargue') return manejarEleccionContenedor(m, sesion);
  if (sesion.paso === 'confirmar_alargue') return manejarConfirmacion(m, sesion);
  if (sesion.paso === 'elegir_metodo_pago_alargue') return manejarMetodoPago(m, sesion);
  if (sesion.paso === 'esperando_comprobante_alargue') return manejarComprobante(m, sesion);

  const conts = await contenedoresDelCliente(to);
  if (conts.length === 0) {
    await clearSesion(to);
    await sendText(
      to,
      '🙁 No encontramos ningún contenedor entregado a tu nombre en este momento. Escribí *asesor* si creés que es un error.',
    );
    return;
  }
  if (conts.length === 1) return pedirConfirmacion(to, conts[0], sesion);
  await setSesion({ telefono: to, flujo: 'alargar_retiro', paso: 'elegir_contenedor_alargue', contexto: {} });
  await sendList(
    to,
    '⏳ Alargar retiro',
    'Tenés más de un contenedor con nosotros — ¿cuál querés alargar?',
    'Ver contenedores',
    conts.map((c) => ({ id: `alarg:${c.numero}`, title: c.numero })),
  );
}

async function manejarEleccionContenedor(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  const to = m.from;
  if (m.tipo !== 'interactive_list' || !m.seleccionId?.startsWith('alarg:')) {
    await manejarRespuestaInvalida(m, 'Por favor, elegí uno de la lista de arriba. 👆');
    return;
  }
  const numero = m.seleccionId.replace('alarg:', '');
  const cont = (await contenedoresDelCliente(to)).find((c) => c.numero === numero);
  if (!cont) {
    await clearSesion(to);
    await sendText(to, '🙁 Ese contenedor ya no está disponible. Escribí *menú* para volver a empezar.');
    return;
  }
  await pedirConfirmacion(to, cont, sesion);
}

/**
 * ¿Ya se usó el alargue en el ciclo actual de este contenedor? El "ciclo"
 * arranca en la última entrega/recambio (viaje tipo 'entrega' más reciente,
 * no cancelado) — un recambio nuevo abre un ciclo nuevo, así que vuelve a
 * habilitar la extensión.
 */
async function yaUsoElAlargueEsteCiclo(numero: string): Promise<boolean> {
  const [ultimaEntrega] = await query<{ creado_en: string }>(
    `SELECT creado_en FROM viajes WHERE contenedor_numero = $1 AND tipo = 'entrega' AND estado <> 'cancelado' ORDER BY creado_en DESC LIMIT 1`,
    [numero],
  );
  const desde = ultimaEntrega?.creado_en ?? '1970-01-01';
  const [existente] = await query<{ id: string }>(
    `SELECT id FROM pagos WHERE contenedor_numero = $1 AND tipo = 'alargue_retiro' AND estado <> 'rechazado' AND creado_en >= $2 LIMIT 1`,
    [numero, desde],
  );
  return !!existente;
}

async function pedirConfirmacion(to: string, cont: ContenedorCliente, sesion: Sesion): Promise<void> {
  if (await yaUsoElAlargueEsteCiclo(cont.numero)) {
    await escalarAAsesor(
      to,
      sesion,
      `${to} quiere extender de nuevo el retiro del contenedor ${cont.numero} (ya usó su extensión de este ciclo)`,
    );
    return;
  }
  if (!cont.zona) {
    await derivarSinSalida(
      to,
      '🙁 No tenemos la zona cargada para tu contenedor actual.',
      `${to} quiere extender el retiro del contenedor ${cont.numero}, que no tiene zona cargada`,
    );
    return;
  }
  const tarifa = await query<{ precio: string }>(
    'SELECT precio FROM tarifas_departamento WHERE departamento = $1 AND activo = TRUE',
    [cont.zona],
  );
  if (tarifa.length === 0) {
    await derivarSinSalida(
      to,
      '🙁 No encontramos la tarifa para tu zona.',
      `${to} quiere extender el retiro del contenedor ${cont.numero} (zona ${cont.zona} sin tarifa activa)`,
    );
    return;
  }
  const { precio } = tarifa[0];
  const costo = Math.round(Number(precio) * PORCENTAJE_ALARGUE);

  await setSesion({
    telefono: to,
    flujo: 'alargar_retiro',
    paso: 'confirmar_alargue',
    contexto: { numero: cont.numero, costo },
  });
  await sendButtons(
    to,
    `⏳ Extender *${DIAS_ALARGUE} días* más el retiro del contenedor *${cont.numero}* cuesta el *${Math.round(PORCENTAJE_ALARGUE * 100)}%* de tu tarifa: *ARS ${costo.toLocaleString('es-AR')}*.\n\n` +
      'Solo se puede pedir una vez por contenedor. ¿Confirmás la extensión?',
    [
      { id: 'alargue_si', title: '✅ Sí, confirmar' },
      { id: 'alargue_no', title: '↩️ Cancelar' },
    ],
  );
}

async function manejarConfirmacion(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  const to = m.from;
  if (m.seleccionId === 'alargue_no') {
    await clearSesion(to);
    await sendText(to, '👍 Listo, no pedimos el alargue. Escribí *menú* si necesitás algo más.');
    return;
  }
  if (m.seleccionId !== 'alargue_si') {
    await manejarRespuestaInvalida(m, 'Elegí "✅ Sí, confirmar" o "↩️ Cancelar".');
    return;
  }

  // Cuenta corriente aprobada: se confirma solo, sin pedir comprobante ni
  // método de pago — se aplica el vencimiento nuevo al toque y se suma a la deuda.
  if (await tieneCuentaCorrienteAprobada(to)) {
    return registrarAlargueCC(to, sesion);
  }

  await sendButtons(to, '💳 ¿Cómo vas a pagar la extensión?', OPCIONES_METODO_PAGO_ALARGUE);
  await setSesion({ ...sesion, paso: 'elegir_metodo_pago_alargue' });
}

const OPCIONES_METODO_PAGO_ALARGUE = [
  { id: 'metodo_transferencia', title: '💸 Transferencia' },
  { id: 'metodo_efectivo', title: '💵 Efectivo' },
];

/** Maneja la respuesta a "¿Cómo vas a pagar la extensión?". */
async function manejarMetodoPago(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  const to = m.from;

  if (m.seleccionId === 'metodo_efectivo') {
    await registrarAlargue(to, sesion, { medioPago: 'efectivo' });
    return;
  }

  if (m.seleccionId === 'metodo_transferencia') {
    await setSesion({ ...sesion, paso: 'esperando_comprobante_alargue' });
    await sendText(
      to,
      `${datosBancarios()}\n\n` +
        '💸 Transferí y mandame por acá la *foto o PDF* del comprobante.\n\n' +
        '_Escribí *menú* si te arrepentiste y querés volver al inicio._',
    );
    return;
  }

  await manejarRespuestaInvalida(m, 'Por favor, elegí una de las opciones que te mostramos arriba. 👆');
}

async function manejarComprobante(m: MensajeEntrante, sesion: Sesion): Promise<void> {
  const to = m.from;
  if (m.tipo !== 'image' && m.tipo !== 'document') {
    await sendText(to, '📎 Necesito una imagen o PDF del comprobante para poder registrarlo. ¿Podés reenviarlo?');
    return;
  }

  try {
    const { buffer, mime } = await downloadMedia(m.mediaId!);
    const ext = detectarExtensionSegura(buffer, mime);
    if (!ext) {
      await manejarRespuestaInvalida(m, '📎 El archivo enviado no es una imagen o PDF válido. Por favor, enviá una foto o el archivo PDF de tu comprobante.');
      return;
    }
    const filename = `${to}_${Date.now()}.${ext}`;
    const rutaStorage = `comprobantes/${filename}`;
    await subirArchivo(encryptBuffer(buffer), rutaStorage, 'application/octet-stream');
    const rutaCifrada = encrypt(rutaStorage);
    await adjuntarAUltimoMensaje(to, rutaCifrada);
    await registrarAlargue(to, sesion, { rutaCifrada, mediaId: m.mediaId ?? null });
  } catch (err) {
    console.error('Error en flujo de alargue:', err);
    await sendText(to, '⚠️ Tuvimos un problema al procesar el comprobante. Probá reenviarlo en unos minutos.');
  }
}

async function registrarAlargue(
  to: string,
  sesion: Sesion,
  pago: { rutaCifrada?: string; mediaId?: string | null; medioPago?: 'transferencia' | 'efectivo' },
): Promise<void> {
  const numero = sesion.contexto.numero as string;
  const costo = sesion.contexto.costo as number;
  const medioPago = pago.medioPago ?? 'transferencia';

  const [row] = await query<{ id: string }>(
    `INSERT INTO pagos (cliente_telefono, tipo, contenedor_numero, monto, url_comprobante, media_id, estado, medio_pago)
     VALUES ($1, 'alargue_retiro', $2, $3, $4, $5, 'pendiente', $6)
     RETURNING id`,
    [to, numero, costo, pago.rutaCifrada ?? null, pago.mediaId ?? null, medioPago],
  );

  const [alerta] = await query(
    `INSERT INTO alertas (tipo, referencia_id, mensaje)
     VALUES ('alargue_solicitado', $1, $2)
     ON CONFLICT (tipo, referencia_id) WHERE estado <> 'resuelta' DO NOTHING
     RETURNING id, tipo, referencia_id, mensaje, estado, creado_en`,
    [row.id, medioPago === 'efectivo'
      ? `${to} pidió alargar ${DIAS_ALARGUE} días el contenedor ${numero} en EFECTIVO (ARS ${costo})`
      : `${to} pidió alargar ${DIAS_ALARGUE} días el contenedor ${numero} (ARS ${costo})`],
  );
  if (alerta) {
    emitAlerta({
      ...alerta,
      cliente_telefono: to,
      monto: costo,
      pago_estado: 'pendiente',
      tiene_comprobante: !!pago.rutaCifrada,
      medio_pago: medioPago,
    });
  }
  emitRecursoActualizado('pagos');

  await clearSesion(to);
  await sendText(
    to,
    medioPago === 'efectivo'
      ? '✅ ¡Anotado! Tu extensión de retiro quedó registrada — se paga en *efectivo*. Un operador la va a confirmar en breve.\n\n' +
        '_Si en un rato no tenés novedades, escribí *asesor*._'
      : '✅ ¡Recibido! Tu pedido para alargar el retiro quedó *pendiente de validación* por un operador.\n\n' +
        '_Si en un rato no tenés novedades, escribí *asesor*._',
  );
}

/**
 * Alargue para cuenta corriente: sin comprobante ni validación — se aplica
 * el vencimiento nuevo directo sobre el contenedor y se registra el cargo ya
 * `validado` (para que aparezca en el resumen de cuenta, ver
 * reportes.service.ts::itemsCuentaCorriente) en vez de `pendiente`.
 */
async function registrarAlargueCC(to: string, sesion: Sesion): Promise<void> {
  const numero = sesion.contexto.numero as string;
  const costo = sesion.contexto.costo as number;

  const [cont] = await query<{ vence_en: Date | null }>(
    `UPDATE contenedores
        SET vence_en = fn_vencimiento_alargado(numero, $3, $2)
      WHERE numero = $1
      RETURNING vence_en`,
    [numero, DIAS_ALARGUE, DIAS_ALQUILER_ANTES_RETIRO],
  );
  // Si el retiro ya había entrado solo a la bolsa (día antes del vencimiento
  // viejo), se cancela: el cron lo vuelve a crear para la fecha nueva.
  await cancelarRetiroAutomatico(numero);

  const [pago] = await query<{ id: string }>(
    `INSERT INTO pagos (cliente_telefono, tipo, contenedor_numero, monto, estado, es_cuenta_corriente)
     VALUES ($1, 'alargue_retiro', $2, $3, 'validado', TRUE)
     RETURNING id`,
    [to, numero, costo],
  );
  emitRecursoActualizado('pagos');
  emitRecursoActualizado('contenedores');

  // A diferencia del alargue normal, acá no hay nada que un operador tenga
  // que validar (ya se aplicó solo) — pero igual se avisa: es plata que se
  // movió en una cuenta corriente sin que nadie la mirara, y el operador
  // tiene que enterarse aunque sea para revisarlo después (ver 'Resolver' en
  // Alertas.tsx, que ya sabe mostrar este tipo sin botones de Aprobar/Rechazar).
  const [alerta] = await query(
    `INSERT INTO alertas (tipo, referencia_id, mensaje)
     VALUES ('alargue_solicitado', $1, $2)
     ON CONFLICT (tipo, referencia_id) WHERE estado <> 'resuelta' DO NOTHING
     RETURNING id, tipo, referencia_id, mensaje, estado, creado_en`,
    [pago.id, `${to} (cuenta corriente) extendió ${DIAS_ALARGUE} días el contenedor ${numero} — ya se aplicó solo, se sumó ARS ${costo.toLocaleString('es-AR')} a su cuenta.`],
  );
  if (alerta) emitAlerta({ ...alerta, cliente_telefono: to });

  await clearSesion(to);
  await sendText(
    to,
    `✅ ¡Listo! Extendimos *${DIAS_ALARGUE} días* el retiro de tu contenedor *${numero}* — ` +
      `${cont?.vence_en ? `ahora vence el ${formatearFechaCorta(cont.vence_en)}. ` : ''}` +
      `Costo: *ARS ${costo.toLocaleString('es-AR')}* — se agregó a tu cuenta corriente.`,
  );
}
