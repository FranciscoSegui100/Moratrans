import { query } from '../../../config/db';
import { sendText } from '../graphApi';
import { setSesion, clearSesion } from '../session.store';
import { emitAlerta, emitConversacionActualizada } from '../../../config/socket';
import { esFinDeSemana } from '../../../services/diasHabiles.service';
import type { Sesion } from '../session.store';

/**
 * Contraparte de escalarAAsesor: resuelve la alerta 'solicita_asesor' abierta
 * para este teléfono (si hay una) y le devuelve el control al bot (limpia la
 * sesión: modoHumano, asignación, flujo/paso quedan de nuevo en blanco).
 * Compartida por alertas.routes.ts (resolver desde la bandeja de Alertas) y
 * chat.routes.ts (resolver desde la pestaña Conversaciones) — antes cada uno
 * tenía su propia versión y solo la de Alertas resolvía la alerta de verdad;
 * la otra dejaba la fila abierta para siempre (el próximo pedido de asesor
 * del mismo cliente no generaba alerta nueva por el ON CONFLICT DO NOTHING).
 */
export async function resolverAsesor(telefono: string): Promise<void> {
  await query(
    `UPDATE alertas SET estado = 'resuelta' WHERE tipo = 'solicita_asesor' AND referencia_id = $1 AND estado <> 'resuelta'`,
    [telefono],
  );
  await clearSesion(telefono);
  emitConversacionActualizada({ telefono, modo_humano: false, asignado_a: null, asignado_a_nombre: null });
}

/**
 * Genera la alerta para el panel, marca la conversación como tomada por un
 * humano (el bot se calla hasta que el operador la resuelva o la libere desde
 * el panel) y le avisa al cliente. Compartido por:
 *  - consultaAsesor.flow.ts / pedidoCatalogo.flow.ts, al terminar el
 *    formulario obligatorio (el pedido normal para hablar con un asesor).
 *  - estados.ts::manejarRespuestaInvalida, cuando el bot mismo ofrece un
 *    asesor tras no entender la respuesta varias veces seguidas.
 *  - derivarSinSalida, cuando el bot llega a un punto que no puede resolver.
 */
export async function escalarAAsesor(to: string, sesion: Sesion, motivo: string): Promise<void> {
  const [alerta] = await query(
    `INSERT INTO alertas (tipo, referencia_id, mensaje)
     VALUES ('solicita_asesor', $1, $2)
     ON CONFLICT (tipo, referencia_id) WHERE estado <> 'resuelta' DO NOTHING
     RETURNING id, tipo, referencia_id, mensaje, estado, creado_en`,
    [to, motivo],
  );
  if (alerta) emitAlerta({ ...alerta, cliente_telefono: to });

  await setSesion({ ...sesion, contexto: { ...sesion.contexto, modoHumano: true } });
  // La conversación pasa a "Requiere vos": que la lista de Conversaciones lo
  // muestre en vivo, no recién tras un F5.
  emitConversacionActualizada({ telefono: to, modo_humano: true });
  const textoAviso = esFinDeSemana()
    ? '🙋 ¡Anotamos tu mensaje! El lunes nos comunicaremos con vos por acá mismo.'
    : '🙋 ¡Ya avisamos a un asesor! En breve te va a contactar por acá mismo.';
  await sendText(to, textoAviso);
}

/**
 * Callejón sin salida del bot (por ejemplo, no hay tarifa para la zona): el
 * cliente ya hizo todo lo que podía, así que se lo pasa directo al asesor en
 * vez de pedirle que escriba "asesor" (que ahora lo mandaría al formulario
 * obligatorio, ver consultaAsesor.flow.ts). La sesión arranca limpia: el
 * flujo que se cortó ya no tiene cómo seguir.
 */
export async function derivarSinSalida(to: string, textoCliente: string, motivo: string): Promise<void> {
  await sendText(to, textoCliente);
  await escalarAAsesor(to, { telefono: to, flujo: null, paso: null, contexto: {} }, motivo);
}
