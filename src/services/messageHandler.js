import whatsappService from './whatsappService.js';
import appendToSheet from './googleSheetsService.js';
import geminiService, { AI_UNAVAILABLE } from './geminiService.js';
import { createWompiPaymentLink, getWompiTransactionStatus } from './wompiService.js';
import { enviarPedidoALoggro } from './loggroService.js';
import { saveUserDataByNumber } from './googleSheetsService.js';
import { logAxiosError } from './printDetailError.js';
import { downloadImageFromMeta } from './httpRequest/sendToWhatsApp.js';
import { uploadToPublicStorage } from './awsS3Service.js';
import { reportarFalla } from './reportarFallas.js';
import { sesion, tokenFlow, nuevoPedido, obtenerSesion } from './sesiones.js';
import { separarSaludo, esCortesia, esCancelar, esPreguntaGeneral, turnoActual, dentroDeHorario, esPeticionDeProducto } from './conversacion.js';
import { buscarPlatos, enviarTarjetas, hablaDePlatos, textoSinFoto, textoSoloDomingo } from './busquedaPlatos.js';
import { nombrePorId, precios } from '../data/catalogo.js';
import config from '../config/env.js';
import negocio from '../config/negocio.js';
import { datosDe, recordar, olvidar, usarNombres } from './memoria.js';
import { datosEnTexto, telefonoLocal, PAGOS, nombreLimpio, direccionEnTexto } from './datosCliente.js';
import { observacionesEnTexto, sinObservaciones, productosEnTexto, resolverPedazo, esCompra, tieneConector, fraseEleccion, respuestaDuplicado, eleccionEnTexto, esConfirmacion, esperarConfirmacion } from './pedidoTexto.js';
import { precioCsv } from './fotosCatalogo.js';
import { searchProducts } from './crmAdapter.js';

// v3.9: la memoria muestra los productos por su nombre ("[Bot mostró el producto: Perro Suizo]").
usarNombres((id) => nombrePorId[id] ?? id);
const TEXTO_PAGO = { Efectivo: 'en efectivo', Transferencia: 'por transferencia', PSE: 'con PSE (link de pago)' };

/**
 * v3.5 (igual que BlackStationBot): búsqueda de platos con IA y carrusel, conversación
 * coherente (bienvenida una vez por turno, "gracias" ya no reinicia el chat) y
 * seguimiento del pedido (confirmar / agregar / cambiar antes del Flow, recordatorios
 * y adicionales). El estado de cada cliente vive en sesiones.js (antes eran variables
 * globales y dos clientes a la vez se mezclaban).
 */

function isWithinBusinessHours() {
  // Hora de Colombia. Horario: HORA_APERTURA a HORA_CIERRE (por defecto 12:00 p. m. a 10:00 p. m.).
  return dentroDeHorario();
}

const cop = (n) => `$${Number(n || 0).toLocaleString('es-CO')}`;
// Cuentas para transferencia (las mismas del mensaje de siempre; v3.9 también las usa al responder "¿a qué cuenta?").
const CUENTAS_BANCARIAS = `🏦Cuentas bancarias:\n\n*Nequi:* 3135364869\n*Mar** Ari***\n\n*Bancolombia Ahorros:* 70423175395\nMar** Pat** Ari**\n\n*Banco BBVA:* 0614001209`;

// Botones del paso "confirmar pedido" (máx. 20 caracteres por botón).
const BOTONES_CONFIRMAR = [
  { type: 'reply', reply: { id: 'ped_ok', title: 'Confirmar pedido ✅' } },
  { type: 'reply', reply: { id: 'ped_mas', title: 'Agregar más ➕' } },
  { type: 'reply', reply: { id: 'ped_cambiar', title: 'Cambiar pedido ✏️' } },
];

// v3.10 (como BlackStationBot v3.11–v3.13): "¿domicilio o recoger?", "¿alguna observación?", datos por el
// chat cuando no llenan el formulario y "¿es la misma u otra más?" (máx. 3 botones, 20 caracteres).
const BOTONES_ENTREGA = [
  { type: 'reply', reply: { id: 'ent_dom', title: 'Domicilio 🛵' } },
  { type: 'reply', reply: { id: 'ent_rec', title: 'Recoger 🏠' } },
  { type: 'reply', reply: { id: 'ped_mas', title: 'Agregar más ➕' } },
];
// v3.11: solo "Sin observaciones" (el "Agregar más" distraía de lo importante: las indicaciones del pedido).
const BOTONES_OBS = [
  { type: 'reply', reply: { id: 'obs_no', title: 'Sin observaciones ✅' } },
];
const BOTONES_PAGO = [
  { type: 'reply', reply: { id: 'pg_ef', title: 'Efectivo 💵' } },
  { type: 'reply', reply: { id: 'pg_tr', title: 'Transferencia 🏦' } },
  { type: 'reply', reply: { id: 'pg_pse', title: 'PSE (link) 💳' } },
];
const PAGO_POR_BOTON = { pg_ef: 'Efectivo', pg_tr: 'Transferencia', pg_pse: 'PSE' };
const BOTONES_SIN_FLOW = [
  { type: 'reply', reply: { id: 'sf_ok', title: 'Enviar así ✅' } },
  { type: 'reply', reply: { id: 'sf_form', title: 'Llenar formulario 📝' } },
];
const autoEnvios = new Map(); // envío automático tras el último recordatorio (uno por cliente)
const SIN_PEDIDO = 'No encontré un pedido pendiente 🤔. Escríbeme qué quieres pedir o toca *Pedir* 😊';

// Recordatorios del pedido pendiente (un temporizador por cliente).
const temporizadores = new Map();

/** Texto sin tildes y en minúsculas, para comparar palabras. */
const normalizar = (t) => String(t ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

// El Flow de pedido trae la dirección solo si es a domicilio (si viene vacía, recoge en el restaurante).
const RECOGIDA = 'Recogida en restaurante';
const esDomicilio = (datos) => Boolean(String(datos?.address ?? '').trim()) && datos.address !== RECOGIDA;

// Imágenes del encabezado de las plantillas de aviso.
const IMAGEN_PEDIDO = 'https://micarta.s3.us-east-1.amazonaws.com/Copia+de+Reserva+tu+mesa.jpg';
const IMAGEN_RESERVA = 'https://micarta.s3.us-east-1.amazonaws.com/confirmacion_reserva.jpeg';

const transactionToPhoneMap = {}; // id del link de pago Wompi → número del cliente
const paymentRowMap = {};         // número → fecha y hora de la fila del pedido en Sheets
const userOrderDataMap = {};      // número → datos del pedido (para avisos y comprobante)

// Cartas por palabra clave ("tienen hamburguesas", "quiero ver los jugos"…).
const PALABRAS_CARTA = [
  [/\b(bebidas?|jugos?|limonadas?|cocteles?|malteadas?|postres?|brownie|panacota)\b/, 'bebidas_postres'],
  [/\b(comidas? rapidas?|hamburguesas?|burgers?|perros?|hot ?dogs?|salchipapas?|salchipupera|desgranados?|pastas?|mariscos?|camarones|salmon|arroz|arroces|sandwich(es)?|sanduches?|ensaladas?|sushi)\b/, 'rapidas_mariscos'],
  [/\b(para picar|picadas?|platos? fuertes?|churrascos?|steaks?|baby beef|parrilladas?|costillas?|pechugas?|lomo|lomito|rib eye|new york|chicharron(es)?|patacon(es)?|chorizos?|menu infantil|chicken fingers|asados?|barril)\b/, 'picar_fuertes'],
];

class MessageHandler {

  constructor() {
    this.appointmentState = {};
    this.assistandState = {};
  }

  async handleIncomingMessage(message, senderInfo, screen, datosReserva, datosPedido, pedidoStr) {
    try {
      const from = message.from;
      this.tocarSeguimiento(from);
      // Botones del pedido (confirmar, agregar, adicional…) y respuestas de Flows: a cualquier hora,
      // para no dejar a medias un pedido que empezó antes del cierre.
      const boton = message?.interactive?.button_reply?.id ?? message?.interactive?.list_reply?.id;
      if (!isWithinBusinessHours() && message?.type === 'interactive') {
        if (message.interactive.type === 'nfm_reply') {
          await this.respFlow(from, screen, datosReserva, datosPedido, pedidoStr);
          await whatsappService.markAsRead(message.id);
          return;
        }
        if (/^(ped_|cart_|ad_|ent_|obs_|pg_|sf_|dup_)/.test(boton ?? '')) return this.handleMenuOption(from, boton);
      }
      if (isWithinBusinessHours() || from === '573161763710') {
        if (message?.type === 'text') {
          // v3.5: saludo una vez por turno, cortesías, búsqueda de platos con IA y seguimiento del pedido.
          await this.atenderTexto(from, message, senderInfo);

        } else if (message?.type === 'interactive') {
          if (message?.interactive.type === 'nfm_reply') {
            await this.respFlow(from, screen, datosReserva, datosPedido, pedidoStr);
            await whatsappService.markAsRead(message.id);
          }
          else {
            const option = boton;
            await this.handleMenuOption(from, option);
            await whatsappService.markAsRead(message.id);
          }
        } else if (message?.type === 'image' && sesion(from).esperandoComprobante) {
          await this.recibirComprobante(message);
        }
      } else {
        // Pedido de las últimas 3 h ("¿se demora?" después del cierre): lo atiende la IA, no el aviso de horario.
        const pedido = obtenerSesion(from)?.pedido;
        if (message?.type === 'text' && pedido?.enviadoAt && Date.now() - pedido.enviadoAt < 3 * 3600 * 1000) {
          // v3.9: "¿y el valor?", "¿a qué cuenta?" sobre ese pedido → respuesta directa; lo demás, la IA (con memoria).
          const anotados = datosEnTexto(message.text.body);
          if (Object.keys(anotados).length) recordar(from, anotados);
          if (await this.responderSobrePedido(from, message.text.body, anotados)) { await whatsappService.markAsRead(message.id); return; }
          await this.handleAssistandFlow(from, message.text.body, { botones: false });
          await whatsappService.markAsRead(message.id);
          return;
        }
        // v3.4: las respuestas de Flows (reserva), botones e imágenes no traen "text".
        const incomingMessage = message?.text?.body?.toLowerCase().trim() ?? '';
        if (message?.type === 'text' && this.isQuestion(incomingMessage)) {
          this.assistandState[from] = { step: 'question' };
          await this.handleAssistand(from, incomingMessage);
        } else if (message?.type === 'text' && incomingMessage === 'ayuda') {
          await this.helpMenu(from);
        } else if (message?.type === 'text' && incomingMessage === 'carta') {
          await whatsappService.sendMessage(from, "Espera que cargue la carta... 📄");
          await this.sendMedia(from);
        } else if (incomingMessage.includes('menu') || incomingMessage.includes('menú')) {
          await this.catalogo(from);
        } else if (message?.type === 'text' && (incomingMessage === 'ubicacion' || incomingMessage === 'ubicación')) {
          await this.sendLocation(from);
        } else if (message?.type === 'text' && incomingMessage === 'asesor') {
          await this.sendContact(from);
        } else if (message?.type === 'text' && this.isReservation(incomingMessage)) {
          await this.handleMenuOption(from, 'option_2');
        }
        else if (message?.type === 'interactive' && message?.interactive.type === 'nfm_reply' && screen === "RESUMEN") {
          await this.respFlow(from, screen, datosReserva, datosPedido, pedidoStr);
          await whatsappService.markAsRead(message.id);
        } else if (message?.type === 'image' && sesion(from).esperandoComprobante) {
          await this.recibirComprobante(message);
        } else {
          const s = sesion(from);
          if (s.avisoCerradoAt && Date.now() - s.avisoCerradoAt < 2 * 3600 * 1000) {
            // Ya le dijimos que estamos cerrados: respuesta corta en vez de repetir todo.
            await whatsappService.sendMessage(from, `🌙 Ahora estamos cerrados. Te atendemos ${negocio.horarioTexto()} 😊`);
            return;
          }
          s.avisoCerradoAt = Date.now();
          const name = this.firstName(senderInfo);
          const msg = `¡Hola ${name}! 😊\nNuestro horario de atención es ${negocio.horarioTexto()}\nSi necesitas *Reservar* puedes hacerlo en el *botón de Reservas* o si prefieres hablar con la IA🤖 haz tu pregunta con el signo ❓\n\n ¡Gracias por escribirnos! 😊`;
          await this.menuReserva(from);
          await whatsappService.sendMessage(from, msg, message.id);
          return;
        }
      }
    } catch (error) {
      logAxiosError('Error: ', error);
      throw error;
    }
  }

  /**
   * Saludo por PALABRAS (no por pedazos de texto): antes "hi" estaba dentro de
   * "chicharrón" y "chips", "hl" en otras palabras, y "gracias" contaba como saludo:
   * el bot volvía a dar la bienvenida en vez de atender el pedido.
   */
  isGreeting(message) {
    const t = normalizar(message);
    return /^(hola|holi|hello|hi|hl|buenas|buen dia|buenos dias|buenas tardes|buenas noches|saludos|que mas|como estas)\b/.test(t)
      || /\b(hola|buenas tardes|buenas noches|buenos dias)\b/.test(t) && t.split(/\s+/).length <= 4;
  }

  async getDay() {
    // Día de la semana
  const now = new Date();
  const dias = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];
  const diaSemana = dias[now.getDay()];

  return diaSemana;
  }

  isOrder(message) {
    const lower = message.toLowerCase();
    return (
      lower.includes('pedir') ||
      lower.includes('pedido') ||
      lower.includes('orden') ||
      lower.includes('comprar') ||
      lower.includes('domicilio')
    );
  }

  isReservation(message) {
    const lower = message.toLowerCase();
    return (
      lower.includes('reservar') ||
      lower.includes('reserva') ||
      lower.includes('reservacion') ||
      lower.includes('reservación')
    );
  }

  isQuestion(message) {
  const lower = message.toLowerCase();
  return (
    lower.includes('que') ||
    lower.includes('qué') ||
    lower.includes('quien') ||
    lower.includes('quién') ||
    lower.includes('cual') ||
    lower.includes('cuál') ||
    lower.includes('cuando') ||
    lower.includes('cuándo') ||
    lower.includes('porque') ||
    lower.includes('por que') ||
    lower.includes('porqué') ||
    lower.includes('por qué') ||
    lower.includes('para que') ||
    lower.includes('para qué') ||
    lower.includes('donde') ||
    lower.includes('dónde') ||
    lower.includes('como') ||
    lower.includes('cómo') ||
    lower.includes('cuanto') ||
    lower.includes('cuánto') ||
    lower.includes('pregunta') ||
    lower.includes('¿') ||
    lower.includes('?')
  );
}

  /** Carta que corresponde a lo que escribió el cliente (o null). */
  cartaPorTexto(message) {
    const t = normalizar(message);
    for (const [re, key] of PALABRAS_CARTA) if (re.test(t)) return key;
    return null;
  }

  getSenderName(senderInfo) {
    return senderInfo?.profile?.name || senderInfo?.profile?.username || "Cliente";
  }

  /** Primer nombre del perfil ("~Josse" → "Josse"; con tildes y ñ). */
  firstName(senderInfo) {
    return this.getSenderName(senderInfo).replace(/^[~@]+/, '').match(/^([\p{L}\p{N}_]+)/u)?.[1] || '';
  }

  async sendWelcomeMessage(to, messageId, senderInfo) {
    try {
        const name = this.firstName(senderInfo);
        const welcomeMessage = `¡Hola 👋 ${name}!\nBienvenid@ a *Samuelito RestoBar*🌭🍔🍟\n\n¿En qué te puedo ayudar? 😊\n\nEscribe *ayuda* si la necesitas`;
        await whatsappService.sendMessage(to, welcomeMessage, messageId);
    } catch (error) {
      // (antes llamaba a printDetailedError, que no existe en este archivo)
      logAxiosError('sendWelcomeMessage', error);
    }
  }

  async sendWelcomeMenu(to) {
    const menuMessage = "Elige una Opción";
    const buttons = [
      {
        type: 'reply', reply: { id: 'option_1', title: 'Pedir 🛒' }
      },
      {
        type: 'reply', reply: { id: 'option_2', title: 'Reservar 📋' }
      },
      // {
      //   type: 'reply', reply: { id: 'option_3', title: 'Preguntar 🤖' }
      // }
    ];

    await whatsappService.sendInteractiveButtons(to, menuMessage, buttons);
  }

  async menuOpcionalHiring(to) {
    const menuMessage = "¿Nos ayudarías respondiendo una pequeña encuesta📝?";
    const buttons = [
      {
        type: 'reply', reply: { id: 'opt1', title: 'Si, continuar ✅' }
      },
      {
        type: 'reply', reply: { id: 'option_5', title: 'No, terminar ✖' }
      }
    ];

    await whatsappService.sendInteractiveButtons(to, menuMessage, buttons);
  }

  async botonSi(to) {
    const menuMessage = "¿Deseas bebida🍹🍸 o postre? 🍨🥞 ";
    const buttons = [
      {
        type: 'reply', reply: { id: 'si', title: 'Sí ✅' }
      }
    ];

    await whatsappService.sendInteractiveButtons(to, menuMessage, buttons);
  }

  // v3.5: cada Flow lleva un flow_token con el número del cliente ("pedido:<número>:…"),
  // así el endpoint /flow sabe de quién es aunque dos clientes lo llenen a la vez.
  async menuPedido(to, textos = {}) {
    const action = {
      name: "flow",
      parameters: {
        "flow_message_version": "3",
        "flow_id": config.FLOW_ID_PEDIDO,
        "flow_token": tokenFlow('pedido', to),
        "flow_cta": "Pedido"
      },
    }
    // v3.9: el Flow se abre con lo que el cliente ya dijo (nombre, teléfono, dirección, pago).
    if (config.FLOW_PRECARGA) {
      action.parameters.flow_action = 'navigate';
      action.parameters.flow_action_payload = { screen: 'DETAILS', data: { init_values: this.valoresFlowPedido(to) } };
    }
    return await whatsappService.sendFlow(to, action, textos);
  }

  /**
   * v3.9: valores iniciales del Flow de pedido (las claves son los "name" de los campos del Flow:
   * name, phone, address, pago). Solo van los que se conocen; el cliente los puede cambiar.
   * Si dijo que recoge en el restaurante, la dirección queda vacía (así el Flow lo toma como recogida).
   */
  valoresFlowPedido(to) {
    const d = datosDe(to);
    const v = {};
    if (d.nombre) v.name = d.nombre;
    const tel = telefonoLocal(to);
    if (/^3\d{9}$/.test(tel)) v.phone = tel;
    // v3.10.1: el Flow de Samuelito pregunta "Tu pedido es para:" (paradonde = restaurante | domicilio)
    // y solo muestra la Dirección con "domicilio": por eso la dirección siempre va con paradonde=domicilio.
    if (d.entrega === 'restaurante') v.paradonde = 'restaurante';
    else if (d.entrega === 'domicilio' || d.direccion) v.paradonde = 'domicilio';
    if (d.direccion && v.paradonde === 'domicilio') v.address = d.direccion;
    if (PAGOS.includes(d.pago)) v.pago = d.pago;
    // v3.10: las observaciones para la cocina ("Sin cebolla · Poca salsa") van en Recomendaciones.
    const obs = this.observaciones(to).join(' · ');
    if (obs) v.recomendacion = obs.slice(0, 300);
    return v;
  }
  
  async menuReserva(to) {
    const action = {
      name: "flow",
      parameters: {
        "flow_message_version": "3",
        "flow_id": config.FLOW_ID_RESERVA,
        "flow_token": tokenFlow('reserva', to),
        "flow_cta": "Reserva"
      },
    }
    return await whatsappService.sendFlowReserva(to, action);
  }

  async getDia() {
    // Día de la semana
  const now = new Date();
  const dias = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];
  const diaSemana = dias[now.getDay()];

  return diaSemana
  }
  
async menuCarta(to) {
  let template;
  if (await this.getDia()==="Domingo") {
    template = { 
      type: "product_list",
      header: { 
          type: "text",
          text: "Para Picar 🍤 y Platos Fuertes 🍝🍲"
        },
        body: {
          text: "Da clic abajo para ver"
        },
        action: {
          catalog_id: "899362489478649",
          sections: [
            {
              "title": "ASADOS AL BARRIL",
              "product_items": [
                {
                  "product_retailer_id": "6133f09d5af774183ce25e0f"
                },
                {
                  "product_retailer_id": "6133e891d145504ca38cbeeb"
                },
                {
                  "product_retailer_id": "6133f070d145504ca38cbf3a"
                }
              ]
            },
            {
              "title": "PARA PICAR",
              "product_items": [
                {
                  "product_retailer_id": "5de86e87205aba0e1c990910"
                },
                {
                  "product_retailer_id": "654ffcee0779b105ec6ac3bd"
                },
                {
                  "product_retailer_id": "5dbcae51c557e50e67febfcc"
                },
                {
                  "product_retailer_id": "5dbcad3fc557e50e67febfac"
                },
                {
                  "product_retailer_id": "5dbcae00c557e50e67febfc0"
                },
                {
                  "product_retailer_id": "5dbcb083c557e50e67febfdb"
                },
                // {
                //   "product_retailer_id": "6888523e6fb8ea242c06a0bb"
                // }
              ]
            },
            {
              "title": "PLATOS FUERTES",
              "product_items": [
                {
                  "product_retailer_id": "67981c57bd2f74e33cfce707"
                },
                {
                  "product_retailer_id": "66ef02fa4ff68adb785f09f8"
                },
                {
                  "product_retailer_id": "619e8bd01880235f6d5b27e5"
                },
                {
                  "product_retailer_id": "5dbcb308c557e50e67febff9"
                },
                {
                  "product_retailer_id": "5dbcb38cc557e50e67febffc"
                },
                {
                  "product_retailer_id": "5dc733ad7c14810dfd3fec3f"
                },
                {
                  "product_retailer_id": "6311736932c31c05fbf10f89"
                },
                {
                  "product_retailer_id": "68203e8d7f735e5e48b7ec3b"
                },
                {
                  "product_retailer_id": "5e5ae290338d200e065c3577"
                },
                {
                  "product_retailer_id": "5dbcb3d9c557e50e67fec005"
                },
                {
                  "product_retailer_id": "5dbcb5a6c557e50e67fec022"
                },
                {
                  "product_retailer_id": "5de84c6e205aba0e1c9907d0"
                },
                {
                  "product_retailer_id": "68203ef70ae0923d28d06765"
                },
                {
                  "product_retailer_id": "5dbcb57ec557e50e67fec01f"
                },
                {
                  "product_retailer_id": "654ff6380779b105ec6ac20a"
                },
                {
                  "product_retailer_id": "654ff7ba33294a05ef9f32f7"
                },
                {
                  "product_retailer_id": "61a10ddf1fd14430485f8cb9"
                },
                {
                  "product_retailer_id": "61a2657c1fd14430485f9f0e"
                },
              ],
            },
            {
              "title": "MENÚ INFANTIL",
              "product_items": [ 
                {
                  "product_retailer_id": "6550028ec2087c73f3b7775e"
                },
                {
                  "product_retailer_id": "61a118171fd14430485f8d78"
                },
              ]
            }
          ]
        } 
  }
}
else {
    template = { 
      type: "product_list",
      header: { 
          type: "text",
          text: "Para Picar 🍤 y Platos Fuertes 🍝🍲"
        },
        body: {
          text: "Da clic abajo para ver"
        },
        action: {
          catalog_id: "899362489478649",
          sections: [
          {
            "title": "PARA PICAR",
            "product_items": [
              {
                "product_retailer_id": "5de86e87205aba0e1c990910"
              },
              {
                "product_retailer_id": "654ffcee0779b105ec6ac3bd"
              },
              {
                "product_retailer_id": "5dbcae51c557e50e67febfcc"
              },
              {
                "product_retailer_id": "5dbcad3fc557e50e67febfac"
              },
              {
                "product_retailer_id": "5dbcae00c557e50e67febfc0"
              },
              {
                "product_retailer_id": "5dbcb083c557e50e67febfdb"
              },
              {
                "product_retailer_id": "6888523e6fb8ea242c06a0bb"
              }
            ]
          },
          {
            "title": "PLATOS FUERTES",
            "product_items": [
              {
                "product_retailer_id": "67981c57bd2f74e33cfce707"
              },
              {
                "product_retailer_id": "66ef02fa4ff68adb785f09f8"
              },
              {
                "product_retailer_id": "619e8bd01880235f6d5b27e5"
              },
              {
                "product_retailer_id": "5dbcb308c557e50e67febff9"
              },
              {
                "product_retailer_id": "5dbcb38cc557e50e67febffc"
              },
              {
                "product_retailer_id": "5dc733ad7c14810dfd3fec3f"
              },
              {
                "product_retailer_id": "6311736932c31c05fbf10f89"
              },
              {
                "product_retailer_id": "68203e8d7f735e5e48b7ec3b"
              },
              {
                "product_retailer_id": "5e5ae290338d200e065c3577"
              },
              {
                "product_retailer_id": "5dbcb3d9c557e50e67fec005"
              },
              {
                "product_retailer_id": "5dbcb5a6c557e50e67fec022"
              },
              {
                "product_retailer_id": "5de84c6e205aba0e1c9907d0"
              },
              {
                "product_retailer_id": "68203ef70ae0923d28d06765"
              },
              {
                "product_retailer_id": "5dbcb57ec557e50e67fec01f"
              },
              {
                "product_retailer_id": "654ff6380779b105ec6ac20a"
              },
              {
                "product_retailer_id": "654ff7ba33294a05ef9f32f7"
              },
              {
                "product_retailer_id": "61a10ddf1fd14430485f8cb9"
              },
              {
                "product_retailer_id": "61a2657c1fd14430485f9f0e"
              },
            ],
          },
          {
            "title": "MENÚ INFANTIL",
            "product_items": [ 
              {
                "product_retailer_id": "6550028ec2087c73f3b7775e"
              },
              {
                "product_retailer_id": "61a118171fd14430485f8d78"
              },
            ]
          }
        ]
      }
    }
}
  return await whatsappService.sendMenu(to, template);
}

  async menuCarta2(to) {
    try {
      const template = {
        type: "product_list",
      header: { 
          type: "text",
          text: "Pastas, Arroces, Comidas Rápidas 🍔 y Mariscos 🍤"
        },
        body: {
          text: "Da clic abajo para ver"
        },
        action: {
          catalog_id: "899362489478649",
          sections: [
          {
            "title": "PASTAS",
            "product_items": [
              {
                "product_retailer_id": "632df4983bcfe31bedde0e45"
              },
              {
                "product_retailer_id": "5dd9dc26b928d20df3b63e49"
              },
            ]
          },
          {
            "title": "PESCADOS Y MARISCOS",
            "product_items": [
              {
                "product_retailer_id": "619d6d801880235f6d5b1c36"
              },
              {
                "product_retailer_id": "5dcf187deea63f0df843be1e"
              },
              {
                "product_retailer_id": "5e34ebb51ffca60e28d763ef"
              },
            ]
          },
          {
            "title": "ARROCES",
            "product_items": [
              {
                "product_retailer_id": "61a110b91880235f6d5b45a3"
              },
              {
                "product_retailer_id": "5f9b5233ef1e265d296b0f8d"
              },
            ]
          },
          {
            "title": "SÁNDWICHES",
            "product_items": [
              {
                "product_retailer_id": "6796793106b0703ef18a9f72"
              },
            ]
          },
          {
            "title": "ENSALADAS",
            "product_items": [
              {
                "product_retailer_id": "61a119621880235f6d5b4644"
              },
              {
                "product_retailer_id": "61a119421fd14430485f8d96"
              },
            ]
          },
          {
            "title": "SUSHI",
            "product_items": [
              {
                "product_retailer_id": "618b0decad2f690565ff0342"
              },
            ]
          },
          {
            "title": "COMIDAS RÁPIDAS",
            "product_items": [
              {
                "product_retailer_id": "5f9b5636ef1e265d296b0fd3"
              },
              {
                "product_retailer_id": "5dbcb612c557e50e67fec02b"
              },
              {
                "product_retailer_id": "5dbcb645c557e50e67fec02e"
              },
              {
                "product_retailer_id": "67981bf757fc699d06fbe11c"
              },
              {
                "product_retailer_id": "5ef55e5619721c49eb8bb24a"
              },
              {
                "product_retailer_id": "5dbcb6a5c557e50e67fec03e"
              },
              {
                "product_retailer_id": "5dbcb67cc557e50e67fec031"
              },
              {
                "product_retailer_id": "5dc7332e7c14810dfd3fec34"
              },
              {
                "product_retailer_id": "5f9b3922ef1e265d296b0d95"
              },
              {
                "product_retailer_id": "5dc7337b7c14810dfd3fec38"
              },
            ]
          },
        ]
      } 
  }
    return await whatsappService.sendMenu(to, template);
  }
  catch (error) {
      logAxiosError('menuCarta2', error); // (antes printDetailedError, que no existe: el error se perdía)
    }
}

  async menuCarta3(to) {
    const template = { 
      type: "product_list",
      header: { 
          type: "text",
          text: "Jugos 🍹cócteles 🍸 y bebidas 🍺"
        },
        body: {
          text: "Da clic abajo para ver"
        },
        action: {
          catalog_id: "899362489478649",
          sections: [
          {
            "title": "BEBIDAS y JUGOS",
              "product_items": [
                {
                  "product_retailer_id": "5dc099e151aceb0dd757c620"
                },
                {
                  "product_retailer_id": "5dbe24b354eef30e209928e8"
                },
                {
                  "product_retailer_id": "6a330907fcb370a10498d9ac"
                },
                {
                  "product_retailer_id": "5dc0a48751aceb0dd757c6fa"
                },
                {
                  "product_retailer_id": "5dc0a48751aceb0dd757c6fb"
                },
                {
                  "product_retailer_id": "5dc0a48751aceb0dd757c6fc"
                },
                {
                  "product_retailer_id": "5dc0a60f51aceb0dd757c70f"
                },
            ]
          },
          {
            "title": "POSTRES y MALTEADAS",
              "product_items": [
                {
                  "product_retailer_id": "5dc4ce4651aceb0dd757e786"
                },
                {
                  "product_retailer_id": "639c9b7d3c1b5a05f0d8fb97"
                },
                {
                  "product_retailer_id": "5f9b455cef1e265d296b0eab"
                },
                {
                  "product_retailer_id": "639c9ba452617c1b981ee446"
                },
                {
                  "product_retailer_id": "65500860c2087c73f3b778a3"
                },
                {
                  "product_retailer_id": "6133e235d145504ca38cbd7e"
                },
            ]
          }
        ]
    }
  }
    
    return await whatsappService.sendMenu(to, template);
  }

  async encuesta(to) {
    const action = {
      name: "flow",
      parameters: {
        "flow_message_version": "3",
        "flow_id": config.FLOW_ID_ENCUESTA,
        "flow_token": tokenFlow('encuesta', to),
        "flow_cta": "Encuesta"
      },
    }
    return await whatsappService.sendFlowEncuesta(to, action);
  }

  async catalogo(to) {
    const template = { 
      name: "catalogosamuelito ",
      language: { 
          code: "Es_Co" },
      components: [
          {
            type: "button",
            sub_type: "CATALOG",
            index: 0
          }
      ]
    };
    await whatsappService.sendCatalogo(to, template);
  }

  waiting = (delay, callback) => {
    setTimeout(callback, delay);
  };
  
  async handleMenuOption(to, option) {
    let response;
    // v3.5: confirmar / agregar / cambiar el pedido y adicionales.
    switch (option) {
      case 'ped_ok': return this.confirmarPedido(to);
      case 'ped_mas': return this.prepararCarrito(to, 'agregar');
      case 'ped_cambiar': return this.prepararCarrito(to, 'reemplazar');
      case 'ped_seguir': { // v3.11: "Seguir con mi pedido" (desde "¿Qué más quieres agregar?")
        const s = sesion(to);
        if (!this.pedidoPendiente(to)) return whatsappService.sendMessage(to, SIN_PEDIDO);
        s.modoCarrito = null;
        if (s.pedido) s.pedido.ultimoRecordatorioAt = 0;
        return s.pedido?.estado === 'confirmar' ? this.pedirConfirmacion(to) : this.recordarPedido(to);
      }
      case 'cart_sumar': return this.usarCarritoNuevo(to, 'agregar');
      case 'cart_reemplazar': return this.usarCarritoNuevo(to, 'reemplazar');
      case 'ad_si': return this.procesarAdicional(to);
      case 'ad_no': return this.usarCarritoNuevo(to, 'nuevo');
      // v3.10: entrega, observaciones, datos sin formulario y plato repetido.
      case 'ent_dom': case 'ent_rec':
        if (!this.pedidoPendiente(to)) return whatsappService.sendMessage(to, SIN_PEDIDO);
        recordar(to, { entrega: option === 'ent_dom' ? 'domicilio' : 'restaurante' });
        if (sesion(to).pedido?.estado === 'datos') return this.completarSinFlow(to);
        return this.pedirConfirmacion(to);
      case 'obs_no':
        if (!this.pedidoPendiente(to)) return whatsappService.sendMessage(to, SIN_PEDIDO);
        recordar(to, { obsListas: true });
        return this.pedirConfirmacion(to);
      case 'pg_ef': case 'pg_tr': case 'pg_pse':
        if (!this.pedidoPendiente(to)) return whatsappService.sendMessage(to, SIN_PEDIDO);
        recordar(to, { pago: PAGO_POR_BOTON[option] });
        if (sesion(to).pedido?.estado === 'datos') return this.completarSinFlow(to);
        return this.recordarPedido(to);
      case 'sf_ok':
        if (!this.pedidoPendiente(to) || sesion(to).pedido?.estado !== 'datos') return whatsappService.sendMessage(to, SIN_PEDIDO);
        return this.completarSinFlow(to);
      case 'sf_form':
        if (!this.pedidoPendiente(to)) return whatsappService.sendMessage(to, SIN_PEDIDO);
        await this.menuPedido(to);
        if (autoEnvios.has(to)) this.programarEnvioAuto(to); // le damos otro rato para llenarlo
        return;
      case 'dup_misma': return this.resolverDuplicado(to, 'misma');
      case 'dup_otra': return this.resolverDuplicado(to, 'otra');
      case 'dup_total': return this.resolverDuplicado(to, 'total');
      default: break;
    }
    // v3.5: una carta por palabra clave ("quiero ver las hamburguesas").
    if (typeof option === 'string' && option.startsWith('cat:')) {
      const key = option.slice(4);
      if (key === 'bebidas_postres') return this.menuCarta3(to);
      if (key === 'rapidas_mariscos') await this.menuCarta2(to);
      else await this.menuCarta(to);
      await this.botonSi(to);
      return;
    }
    switch (option) {
      case 'option_1':
        // v3.11: la carta completa sale UNA vez por turno; después, solo lo que pida (ver menuPrincipal).
        await this.menuPrincipal(to);
        break;
      case 'ver_carta':
        await whatsappService.sendMessage(to, "Espera que cargue la carta... 📄");
        await this.sendMedia(to);
        break;
      case 'option_2':
        await this.sendMediaEvento(to);
        await this.menuReserva(to);
        break;
      case 'option_3':
        this.assistandState[to] = { step: 'question' };
        response = 'Realiza tu pregunta: ';
        break;
      case 'option_4':
        response = "Te esperamos en nuestro restaurante! 📍";
        await this.sendLocation(to);
        break;
      case 'option_5':
        response = "Es un placer para nosotros servirte, que disfrutes de tu pedido 😊👩‍🍳\nVuelve pronto!";
        break;
      case 'op_3':
        response = 'Escribe a nuestro Whatsapp personal🤗';
        await this.sendContact(to);
        break;
      case 'opt1':
        await this.encuesta(to);
        break;
      case 'si':
        await this.menuCarta3(to);
        break;
      default:
        this.assistandState[to] = { step: 'question' };
    }
    if (response) {
      await whatsappService.sendMessage(to, response);
    }
  }

  async handleAppointmentFlow(to, message) {
    const state = this.appointmentState[to];
    delete this.appointmentState[to];
    let response;
  
    switch (state.step) {
      case 'reserva':
        await this.menuReserva(to);
        break;
      default:
        response = "Lo siento 😔 no entendí tu respuesta\nPor Favor, elige una de las opciones del menú.";
        await whatsappService.sendMessage(to, response);
      }
  }

  /** (Compatibilidad) Antes mandaba el Flow de una vez; ahora primero se confirma el pedido. */
  async handleHiringFlow(to) {
    return this.pedirConfirmacion(to);
  }

  /**
   * Cobro según el medio de pago elegido en el Flow (Efectivo, PSE o Transferencia).
   * Se usa al llenar el Flow y también para los ADICIONALES (mismos datos, sin volver a llenarlo).
   * Devuelve el texto para el cliente.
   */
  async cobrarPedido(to, datosPedido, pedidoStr, { adicional = false } = {}) {
    let response;
    // v3.10: observaciones y "pedido por chat" también en el aviso al negocio (no solo en Loggro).
    const rec = String(datosPedido?.datos?.recomendacion ?? '').trim();
    const porChat = datosPedido?.datos?.porChat && !adicional ? '  |  💬 Pedido por chat (sin formulario)' : '';
    const pedidoStrTemplate = `${String(pedidoStr ?? '').replace(/\n/g, '  |  ')}${rec && !adicional ? `  |  📝 ${rec}` : ''}${porChat}`;
    const datos = datosPedido.datos;
    const direccion = esDomicilio(datos) ? datos.address : RECOGIDA;
    if (datos.pago === "Efectivo") {
      const templateVars = [
        datos.name,
        datos.phone,
        direccion,
        pedidoStrTemplate,
        datos.pago,
        datosPedido.monto ? datosPedido.monto.toLocaleString('es-CO') : ""
      ];
      await this.avisarNumerosOficiales("mensaje_nuevo_pedido", IMAGEN_PEDIDO, templateVars);
      response = adicional
        ? `✅ ¡Adicional recibido! Lo sumamos a tu pedido.\n*Total del adicional:* ${cop(datosPedido.monto)} (pagas en efectivo al recibir) 🤗`
        : "✅¡Pedido recibido!\nPronto nos pondremos en contacto contigo! 🤗";
    } else if (datos.pago === "PSE") {
      try {
        userOrderDataMap[to] = {
          ...datos,
          address: direccion,
          monto: datosPedido.monto,
          pedidoStr: pedidoStrTemplate
        };
        // Generar enlace de pago WOMPI (con el domicilio incluido si aplica)
        const idlink = await createWompiPaymentLink(
          datosPedido.monto * 100, // Monto en centavos
          "COP",
          pedidoStr
        );
        transactionToPhoneMap[idlink] = to;
        // Enviar mensaje con el enlace de pago
        response = `*Resumen de tu pedido*🛒:\n\n${pedidoStr}\n*Total:* $${datosPedido.monto.toLocaleString('es-CO')} COP\n\nUtiliza el siguiente *link de pago*:\n\nhttps://checkout.wompi.co/l/${idlink}\n\nLuego de realizar el pago espera unos segundos y automáticamente te lo confirmamos! 😊`;
      } catch (error) {
        response = "Hubo un problema al generar el enlace de pago. Por favor, intenta nuevamente.";
        reportarFalla(error, { to, step: 'generar el link de pago de Wompi (PSE)', monto: datosPedido.monto, pedido: pedidoStrTemplate });
      }
    } else if (datos.pago === "Transferencia") {
      userOrderDataMap[to] = {
        ...datos,
        address: direccion,
        monto: datosPedido.monto,
        pedidoStr: pedidoStrTemplate
      };
      sesion(to).esperandoComprobante = true;
      response = `*Resumen de tu pedido*🛒:\n\n${pedidoStr}\n*Total:* $${datosPedido.monto.toLocaleString('es-CO')} COP\n\n${CUENTAS_BANCARIAS}\n\nLuego, envíanos el comprobante de la transferencia (captura) para confirmar tu pedido 😊`;
    }
    return response;
  }

  async respFlow(to, screen, datosReserva, datosPedido, pedidoStr) {
    let response;
    if (screen === "SUMMARY") {
      // v3.10: el pedido ya se había enviado con los datos del chat y luego llenó el formulario:
      // no se cobra ni se avisa otra vez (flow.js tampoco repite la comanda).
      const ped = obtenerSesion(to)?.pedido;
      if (ped?.porChat && ped.flowTardio) {
        ped.flowTardio = false;
        if (datosPedido && ped.datos) datosPedido.datos = ped.datos;
        await whatsappService.sendMessage(to, 'Tu pedido ya lo habíamos enviado a la cocina ✅ con los datos que nos diste por el chat. Si necesitas cambiar algo, escríbele a un asesor 👇');
        await this.sendContact(to);
        return;
      }
      if (!datosPedido?.datos) {
        await whatsappService.sendMessage(to, 'No encontré los datos de tu pedido 😔. Vuelve a enviarlo desde el carrito, por favor.');
        return;
      }
      // v3.9: lo que puso en el Flow queda en la memoria del turno (para "¿y el valor?", adicionales, la IA).
      const dir = String(datosPedido.datos.address ?? '').trim();
      // (v3.10: la entrega no se guarda: el siguiente pedido la vuelve a preguntar; la dirección sí, para precargarla.)
      recordar(to, { pago: datosPedido.datos.pago, nombre: datosPedido.datos.name, direccion: esDomicilio(datosPedido.datos) ? dir : undefined });
      // Domicilio ($3.000) solo si escribió una dirección, y una sola vez aunque el Flow llegue repetido.
      if (esDomicilio(datosPedido.datos)) {
        if (!datosPedido.domicilioIncluido) {
          datosPedido.monto = Number(datosPedido.monto || 0) + negocio.domicilio;
          datosPedido.domicilioIncluido = true;
        }
      } else {
        datosPedido.datos.address = RECOGIDA;
      }
      response = await this.cobrarPedido(to, datosPedido, pedidoStr);
      if (response) await whatsappService.sendMessage(to, response);
      // En efectivo el pedido ya quedó: se ofrece la encuesta (después del "¡Pedido recibido!").
      if (datosPedido.datos.pago === "Efectivo") await this.menuOpcionalHiring(to);
      return;
    } else if (screen === "RESUMEN") {
      if (!datosReserva) {
        await whatsappService.sendMessage(to, 'No encontré los datos de tu reserva 😔. Vuelve a llenarla, por favor.');
        await this.menuReserva(to);
        return;
      }
      const horario = datosReserva.evento === "Festival Gastronomico" 
        ? 'hora' 
        : datosReserva.evento === "Cumpleaños" 
          ? 'horario'
          : datosReserva.evento === "Reserva normal"
          ? 'horanormal'
          : "";
      
      const calendario = datosReserva.evento === "Festival Gastronomico" 
        ? 'fechafestival' 
        : datosReserva.evento === "Cumpleaños" 
          ? 'fecha'
          : datosReserva.evento === "Reserva normal"
          ? 'fechanormal'
          : "";

      // Variables para la plantilla (en el orden del body)
      const templateVars = [
        datosReserva.nombre,
        datosReserva.celular,
        datosReserva.evento,
        datosReserva[calendario],
        datosReserva[horario],
        datosReserva.cuantos,
        datosReserva.donde
      ];

      for (const numero of [to, ...negocio.numerosOficiales]) {
        await whatsappService.sendTemplateReserva(numero, IMAGEN_RESERVA, templateVars);
      }
      await this.sendLocation(to);

    } else if (screen === "RATE") {
      response = "¡Recibido!\nMuchas gracias por tu opinión! 🤗";
    }
    if (response) {
      await whatsappService.sendMessage(to, response);
    }
  }

  /** Comprobante de transferencia (imagen) → S3 → aviso a los números oficiales. */
  async recibirComprobante(message) {
    const from = message.from;
    sesion(from).esperandoComprobante = false;
    const datosUsuario = userOrderDataMap[from] || {};
    let publicUrl = IMAGEN_PEDIDO;
    try {
      // 1. Descargar la imagen de Meta y 2. subirla a S3
      const imageBuffer = await downloadImageFromMeta(message.image.url);
      publicUrl = await uploadToPublicStorage(imageBuffer, message.image.mime_type);
    } catch (error) {
      logAxiosError('comprobante', error);
      reportarFalla(error, { to: from, level: 'warning', step: 'descargar el comprobante de Meta y subirlo a S3' });
    }
    // 3. Enviar la imagen a los números oficiales
    const templateVars = [
      datosUsuario.name || "",
      datosUsuario.phone || "",
      datosUsuario.address || "",
      datosUsuario.pedidoStr || "",
      datosUsuario.pago || "",
      datosUsuario.monto ? datosUsuario.monto.toLocaleString('es-CO') : "",
    ];
    await this.avisarNumerosOficiales("comprobante_pago", publicUrl, templateVars);

    const msg = "Gracias por compartirnos el comprobante de tu pago ✅\n\nPronto nos pondremos en contacto contigo para confirmar tu pedido 😊";
    await whatsappService.sendMessage(from, msg);
    await this.menuOpcionalHiring(from);
  }

  async avisarNumerosOficiales(plantilla, imagen, templateVars) {
    for (const numero of negocio.numerosOficiales) {
      await whatsappService.sendTemplateComprobantePago(numero, plantilla, imagen, templateVars);
    }
  }

  async handleWompiEvent(transaction) {
    try {
      const transactionId = transaction.id;
      const paymentLinkId = transaction.payment_link_id;
      const phone = transactionToPhoneMap[paymentLinkId];
      const spreadsheetId = process.env.SPREADSHEETID_PEDIDO;
      
      if (!phone) {
        console.error("No se encontró el número de WhatsApp para la transacción:", paymentLinkId);
        reportarFalla(new Error(`Pago de Wompi sin cliente asociado (link ${paymentLinkId}): el cliente no recibió la confirmación`), { step: 'evento de pago de Wompi', transaccion: transaction.id, estado: transaction.status });
        return;
      }
      let status;
      try {
        status = await getWompiTransactionStatus(transactionId);
      } catch (error) {
        console.error("Error consultando el estado de la transacción:", error);
        return;
      }
      console.log(`Estado de la transacción ${transactionId}: ${status}`);
      let estadoPago;
      if (status === "APPROVED") {
        estadoPago = "Pagado";
      }
      else if (status === "DECLINED" || status === "VOIDED" || status === "ERROR") {
        estadoPago = "Rechazado";
      } else if (status === "PENDING") {
        estadoPago = "Pendiente";
      } else {
        estadoPago = status;
      }
      const fechayhora = paymentRowMap[phone]
      await saveUserDataByNumber({ numero: phone, fechayhora, estado: estadoPago }, spreadsheetId);

      let statusMsg = "";
      if (status === "APPROVED") {
        // Antes se buscaba con el número del último cliente que escribió; ahora, con el de la transacción.
        const datosUsuario = userOrderDataMap[phone] || {};
        const templateVars = [
          datosUsuario.name || "",
          datosUsuario.phone || "",
          datosUsuario.address || "",
          datosUsuario.pedidoStr || "",
          datosUsuario.pago || "",
          datosUsuario.monto ? datosUsuario.monto.toLocaleString('es-CO') : "",
        ];
        await this.avisarNumerosOficiales("mensaje_nuevo_pedido", IMAGEN_PEDIDO, templateVars);

        statusMsg = "✅ ¡Pago aprobado!\nTu pedido está confirmado.\nPronto nos pondremos en contacto contigo.";
        await this.menuOpcionalHiring(phone);
      } else if (status === "DECLINED" || status === "VOIDED" || status === "ERROR") {
        statusMsg = "❌ El pago fue rechazado\nPor favor, revisa tu medio de pago. Si deseas reintentar, utiliza el mismo link de pago que te enviamos anteriormente.";
      } else if (status === "PENDING") {
        statusMsg = "⏳ Tu pago está pendiente de confirmación.\nTe avisaremos cuando se apruebe.";
      } else {
        statusMsg = `El estado de tu transacción es: ${status}`;
      }
 
      await whatsappService.sendMessage(phone, statusMsg);

    } catch (error) {
      console.error("Error en handleWompiEvent:", error);
    }
  }

  async helpMenu(to) {
    const response = "Bienvenido al menú de ayuda de *Samuelito Restobar*\n\nPara hacer una pregunta escríbela finalizando con el signo *?*\n\nSi tienes alguna consulta o requerimiento hazla con palabras interrogantes (Qué, Cómo, Por qué, etc.)\n\nPara solicitar la carta escribe *Carta*\nPara hablar con un asesor escribe *Asesor*\nPara solicitar la ubicación escribe *Ubicacion*\n\nEspero te sirva! 😊"
  
    await whatsappService.sendMessage(to, response);
  }

  async sendMedia(to) {
    const mediaUrl = 'https://micarta.s3.us-east-1.amazonaws.com/crm/7c9e0325-6a8e-4198-a2f8-0611896a6e6a/knowledge/e43b6d3a-ba68-4de7-82bf-70c1bec50f39.pdf';
    const caption = '¡Aquí tienes la carta!';
    const type = 'document';

    await whatsappService.sendMediaMessage(to, type, mediaUrl, caption);
  }
  
  async sendMediaEvento(to) {
    const mediaUrl = 'https://micarta.s3.us-east-1.amazonaws.com/Reserva+tu+mesa.jpg';
    // const caption = '¡Reserva tu mesa!';
    const type = 'image';

    await whatsappService.sendMediaMessage(to, type, mediaUrl);
  }

  completeHiring(productos, data, numero) {
    let fechayhora = new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' });
    let userData;
    const spreadsheetId = process.env.SPREADSHEETID_PEDIDO;
      userData = [
        numero,
        data.name,
        productos,
        data.address,
        data.phone,
        data.pago,
        data.recomendacion,
        fechayhora,
      ]
    paymentRowMap[numero] = fechayhora;
    appendToSheet(userData, spreadsheetId);
  }
  
completeOrder(productos, data, { adicional = false } = {}) {
  const waiterOrderArea = {
    // Barril
    "6134f560fd56a10e49c4f666": [
      "6133f09d5af774183ce25e0f",
      "6133e891d145504ca38cbeeb",
      "6133f070d145504ca38cbf3a",
    ],
    // Cocina
    "5da0e17b86a93953dd2763bc": [
      "5de86e87205aba0e1c990910",
      "654ffcee0779b105ec6ac3bd",
      "5dbcae51c557e50e67febfcc",
      "5dbcad3fc557e50e67febfac",
      "5dbcae00c557e50e67febfc0",
      "5dbcb083c557e50e67febfdb",
      "6888523e6fb8ea242c06a0bb",
      "67981c57bd2f74e33cfce707",
      "66ef02fa4ff68adb785f09f8",
      "619e8bd01880235f6d5b27e5",
      "5dbcb308c557e50e67febff9",
      "5dbcb38cc557e50e67febffc",
      "5dc733ad7c14810dfd3fec3f",
      "68203e8d7f735e5e48b7ec3b",
      "5e5ae290338d200e065c3577",
      "67981d4d8460dcaf720f2284",
      "5dcf187deea63f0df843be1e",
      "5dbcb3d9c557e50e67fec005",
      "6311736932c31c05fbf10f89",
      "5dbcb5a6c557e50e67fec022",
      "5de84c6e205aba0e1c9907d0",
      "68203ef70ae0923d28d06765",
      "5dbcb57ec557e50e67fec01f",
      "654ff6380779b105ec6ac20a",
      "654ff7ba33294a05ef9f32f7",
      "61a10ddf1fd14430485f8cb9",
      "61a2657c1fd14430485f9f0e",
      "6550028ec2087c73f3b7775e",
      "61a118171fd14430485f8d78",
      "619d6d801880235f6d5b1c36",
      "632df4983bcfe31bedde0e45",
      "5dd9dc26b928d20df3b63e49",
      "5e34ebb51ffca60e28d763ef",
      "61a110b91880235f6d5b45a3",
      "5f9b5233ef1e265d296b0f8d",
      "6796793106b0703ef18a9f72",
      "61a119621880235f6d5b4644",
      "61a119421fd14430485f8d96",
      "618b0decad2f690565ff0342",
      "67981a7ca9cfd2df9753864e",
      "5f9b5636ef1e265d296b0fd3",
      "5dbcb612c557e50e67fec02b",
      "5dbcb645c557e50e67fec02e",
      "67981bf757fc699d06fbe11c",
      "5ef55e5619721c49eb8bb24a",
      "5dbcb6a5c557e50e67fec03e",
      "5dbcb67cc557e50e67fec031",
      "5dc7332e7c14810dfd3fec34",
      "5f9b3922ef1e265d296b0d95",
      "5dc7337b7c14810dfd3fec38",

    ],
    // Bar
    "5da0e1817511f32c929a0078": [
      "5dc099e151aceb0dd757c620",
      "5dbe24b354eef30e209928e8",
      "5dc0a48751aceb0dd757c6fa",
      "5dc0a48751aceb0dd757c6fb",
      "5dc0a48751aceb0dd757c6fc",
      "5dc0a60f51aceb0dd757c70f",
      "5dc4ce4651aceb0dd757e786",
      "639c9b7d3c1b5a05f0d8fb97",
      "5f9b455cef1e265d296b0eab",
      "639c9ba452617c1b981ee446",
      "65500860c2087c73f3b778a3",
      "6133e235d145504ca38cbd7e",
      "6a330907fcb370a10498d9ac"
    ]
  };

  function getWaiterOrderArea(productId) {
    for (const [areaId, productIds] of Object.entries(waiterOrderArea)) {
      if (productIds.includes(productId)) {
        return areaId;
      }
    }
    return null;
  }

  // Construye el array de orders con waiterOrderArea y solo la recomendación del cliente
  const orders = productos.map(item => ({
    product: item.product_retailer_id,
    locationStock: "5d4619b4a8337b56866de6ff",
    waiterOrderArea: getWaiterOrderArea(item.product_retailer_id),
    quantity: item.quantity,
    unit_price: item.item_price,
    notes: data.recomendacion || ""
  }));

  // Si hay domicilio, agrégalo como un producto más (en un ADICIONAL no se cobra otra vez)
  if (!adicional && esDomicilio(data)) {
    orders.push({
      product: "677ad5b1b4797f0dcba09e41",
      locationStock: "5d4619b4a8337b56866de6ff",
      quantity: 1,
      unit_price: 3000,
      notes: "Domicilio"
    });
  }

  const pedidoLoggro = {
    table: "6939640ddf7998fb29e63fab",
    groupName: `${adicional ? '➕ ADICIONAL\n' : ''}${data.porChat && !adicional ? '💬 PEDIDO POR CHAT (sin formulario)\n' : ''}Nombre: ${data.name}\nTeléfono: ${data.phone}\nDirección: ${esDomicilio(data) ? data.address : RECOGIDA}`,
    orders
  };

  enviarPedidoALoggro(pedidoLoggro);
}

  completeSurvey(data, numeroCliente) {
    let fechayhora = new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' });
    let userData;
    const spreadsheetId = process.env.SPREADSHEETID_SURVEY;
    const numero = numeroCliente || "No disponible"; // viene del flow_token (antes: el último que escribió)
      userData = [
        numero,
        data.experiencia_cliente,
        data.servicio_cliente,
        data.calidad_comida,
        data.recomendacion,
        data.comentarios,
        fechayhora,
      ]

    appendToSheet(userData, spreadsheetId);
  }

  completeAppointment(data, numeroCliente) {
    let fechayhora = new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' });
    const spreadsheetId = process.env.SPREADSHEETID_RESERVA;
    const number = numeroCliente || "No disponible"; // viene del flow_token (antes: el último que escribió)
    const horario = data.evento === "Festival Gastronomico" 
      ? 'hora' 
      : data.evento === "Cumpleaños" 
        ? 'horario'
        : data.evento === "Reserva normal"
        ? 'horanormal'
        : "";
    const calendario = data.evento === "Festival Gastronomico" 
      ? 'fechafestival' 
      : data.evento === "Cumpleaños" 
        ? 'fecha'
        : data.evento === "Reserva normal"
        ? 'fechanormal'
        : "";
    const userData = [
      number,
      data.nombre,
      data.celular,
      data.evento,
      data[calendario],
      data[horario],
      data.cuantos,
      data.donde,
      fechayhora
    ]

    appendToSheet(userData, spreadsheetId);
  }

  /**
   * Respuesta de la IA del CRM. Si el cliente tiene un pedido sin terminar, después
   * de responder se le recuerda (sin perder el pedido); si no, "¿Resolví tu pregunta?"
   * solo cuando fue una pregunta.
   */
  async handleAssistandFlow(to, message, { botones = true } = {}) {
    delete this.assistandState[to];
    const response = (await geminiService(message, to)) ?? AI_UNAVAILABLE;
    await whatsappService.sendMessage(to, response);
    if (this.pedidoPendiente(to)) {
      await this.recordarPedido(to);
    } else if (botones) {
      await whatsappService.sendInteractiveButtons(to, "¿Resolví tu pregunta?", [
        { type: 'reply', reply: { id: 'option_4', title: "Si, Gracias 😊" } },
        { type: 'reply', reply: { id: 'option_3', title: 'Hacer otra pregunta' } },
        // { type: 'reply', reply: { id: 'op_3', title: 'Hablar con asesor 🤵' } }
      ]);
    }
  }

  async handleAssistand(to, message) {
    const state = this.assistandState[to];
    let response;

    switch (state?.step) {
      case 'question':
        response = (await geminiService(message, to)) ?? AI_UNAVAILABLE;
        break;
      default:
        response = "Lo siento 😔 no entendí tu respuesta\nPor Favor, elige una de las opciones del menú.";
    }

    delete this.assistandState[to];
    await whatsappService.sendMessage(to, response);
  }

  async sendContact(to) {
    const contact = {
      addresses: [
        {
          street: "Calle 10 #9-133",
          city: "La Loma",
          state: "Cesar",
          zip: "201038",
          country: "Colombia",
          country_code: "CO",
          type: "WORK"
        }
      ],
      emails: [
        {
          email: "samuelitorestobar@gmail.com",
          type: "WORK"
        }
      ],
      name: {
        formatted_name: "Samuelito RestoBar",
        first_name: "Samuelito",
        last_name: "RestoBar",
        middle_name: "",
        suffix: "",
        prefix: ""
      },
      org: {
        company: "Samuelito RestoBar",
        department: "Atención al Cliente",
        title: "Representante"
      },
      phones: [
        {
          phone: "+573153652520",
          wa_id: "573153652520",
          type: "WORK"
        }
      ],
      urls: [
        {
          url: "https://www.samuelitorestobar.com/",
          type: "WORK"
        }
      ]
    };

    await whatsappService.sendContactMessage(to, contact);
  }

  async sendLocation(to) {
    const latitude = 9.619971;
    const longitude = -73.592176;
    const name = 'Samuelito Restobar';
    const address = 'Cll 10 #9-133, La Loma, El Paso, Cesar'

    await whatsappService.sendLocationMessage(to, latitude, longitude, name, address);
  }


  // ===========================================================================
  //  v3.5 · Conversación
  // ===========================================================================

  /**
   * Texto del cliente dentro del horario.
   *  1. Saludo: la bienvenida sale UNA vez por turno; "hola, ¿se demora?" atiende la pregunta.
   *  2. "gracias", "ok" → respuesta corta (nunca la bienvenida otra vez).
   *  3. Palabras clave de siempre (ayuda, carta, menú, ubicación, asesor, reservar).
   *  4. Preguntas generales (tiempos, pagos, domicilio, estado del pedido) → IA del CRM.
   *  5. Platos ("me regalas 2 perros") → búsqueda con IA → tarjetas / carrusel
   *     (solo productos con foto en Meta; Asados al Barril solo los domingos).
   *  6. Todo lo demás → IA del CRM (antes quedaba sin respuesta).
   * Si hay un pedido sin terminar, se le recuerda después de responder.
   */
  async atenderTexto(from, message, senderInfo) {
    try {
      return await this.responderTexto(from, message, senderInfo);
    } finally {
      await whatsappService.markAsRead(message.id);
    }
  }

  async responderTexto(from, message, senderInfo) {
    const texto = String(message.text?.body ?? '').trim();
    const s = sesion(from);

    const { saludo, resto } = separarSaludo(texto);
    if (saludo) {
      const turno = turnoActual() ?? 'fuera';
      const primeraVez = s.bienvenidaTurno !== turno;
      if (primeraVez) {
        s.bienvenidaTurno = turno;
        await this.sendWelcomeMessage(from, message.id, senderInfo);
      }
      if (!resto) {
        if (!primeraVez) {
          const nombre = this.firstName(senderInfo);
          await whatsappService.sendMessage(from, `¡Hola de nuevo${nombre ? `, ${nombre}` : ''}! 😊 ¿En qué te puedo ayudar?`);
        }
        if (this.pedidoPendiente(from)) await this.recordarPedido(from);
        else if (primeraVez) await this.sendWelcomeMenu(from);
        return;
      }
    }

    // v3.10: paso del pedido ("¿domicilio o recoger?", "¿alguna observación?", datos que faltan) y
    // observaciones para la cocina ("sin cebolla", "No quiero que le echen salsa de piña") antes de todo.
    const previo = await this.atenderPasoYObservaciones(from, saludo ? resto : texto);
    if (previo.atendido) return;
    const t = previo.texto;
    const lower = t.toLowerCase().trim();
    const pregunta = this.isQuestion(lower);

    // v3.9: pago, recoger/domicilio y dirección que el cliente escriba en cualquier momento.
    const anotados = datosEnTexto(t);
    // v3.12: la dirección con sus mayúsculas y tildes ("barrio La Granja"): el texto sin observaciones viene normalizado.
    if (anotados.direccion) {
      const dirOriginal = direccionEnTexto(saludo ? resto : texto);
      if (dirOriginal && normalizar(dirOriginal) === normalizar(anotados.direccion)) anotados.direccion = dirOriginal;
    }
    if (Object.keys(anotados).length) recordar(from, anotados);
    // v3.9: "¿y el valor?", "pago por transferencia", "a domicilio a la calle…" con un pedido en curso → respuesta directa.
    if (await this.responderSobrePedido(from, t, anotados)) return;

    if (esCortesia(t)) {
      await whatsappService.sendMessage(from, this.pedidoPendiente(from) ? '¡Con gusto! 😊' : '¡Con gusto! 😊 Aquí estamos si necesitas algo más.');
      if (this.pedidoPendiente(from)) await this.recordarPedido(from);
      return;
    }
    if (esCancelar(t) && this.pedidoPendiente(from)) return this.cancelarPedido(from);

    // Palabras clave (igual que antes).
    if (lower === 'ayuda') return this.helpMenu(from);
    if (lower.includes('carta')) {
      await whatsappService.sendMessage(from, "Espera que cargue la carta... 📄");
      return this.sendMedia(from);
    }
    if (/\bmen[uú]\b/.test(lower) && !hablaDePlatos(t)) return this.catalogo(from);
    if (lower === 'ubicacion' || lower === 'ubicación') return this.sendLocation(from);
    if (lower === 'asesor') return this.sendContact(from);
    if (this.isReservation(lower)) return this.handleMenuOption(from, 'option_2');
    if (this.appointmentState[from]) return this.handleAppointmentFlow(from, lower);

    // "Hacer otra pregunta" o preguntas de tiempos, pagos, domicilio, estado del pedido → IA.
    // v3.9: un pedido con datos de pago ("2 perros, pago por transferencia") no es una pregunta general.
    const esPedido = hablaDePlatos(t) && (!pregunta || esPeticionDeProducto(t));
    if (this.assistandState[from] || (esPreguntaGeneral(t) && !esPedido)) return this.handleAssistandFlow(from, t, { botones: pregunta });

    // Platos: la IA completa el nombre y se muestran las tarjetas del catálogo.
    // v3.6: "¿qué hamburguesas tienes?", "¿tienen malteadas?" piden un producto: solo tarjetas, sin texto de la IA.
    const pideProducto = !pregunta || esPeticionDeProducto(t);
    // v3.10: pedido escrito sin carrito ("me envías una clasic burger para el hotel… pago efectivo") → al pedido.
    if (await this.pedidoPorTexto(from, t, { pregunta })) return;
    if (hablaDePlatos(t)) {
      const { tarjetas, sinFoto, soloDomingo } = await buscarPlatos(from, t);
      // v3.10: si después dice "me puedes vender una", es este producto (si se sabe cuál es exactamente).
      const exacto = tarjetas.length === 1 ? resolverPedazo(t) : null;
      s.ultimaTarjeta = exacto?.estado === 'ok' ? { id: exacto.id, at: Date.now() } : null;
      const carta = this.cartaPorTexto(lower);
      if (tarjetas.length > 10 && carta && pideProducto) return this.handleMenuOption(from, `cat:${carta}`); // "quiero una pizza" → la carta completa
      if (tarjetas.length) {
        if (!pideProducto) {
          // "¿la Samuelito Burger qué trae?": responde la IA y debajo quedan las tarjetas para pedir.
          const respuesta = await geminiService(t, from);
          if (respuesta) await whatsappService.sendMessage(from, respuesta);
        }
        await enviarTarjetas(from, tarjetas, t);
        return;
      }
      if (soloDomingo?.length) {
        // "Chicharrón al barril" un martes: solo los domingos.
        await whatsappService.sendMessage(from, textoSoloDomingo(soloDomingo));
        return;
      }
      if (sinFoto?.length && pideProducto) {
        // Lo pidió, pero todavía no tiene foto en Meta (no sale en el catálogo de WhatsApp).
        await whatsappService.sendMessage(from, textoSinFoto(sinFoto));
        return;
      }
    }
    const carta = this.cartaPorTexto(lower);
    if (carta && !pregunta) return this.handleMenuOption(from, `cat:${carta}`);
    if (!pregunta && this.isOrder(lower)) {
      if (this.pedidoPendiente(from)) return this.recordarPedido(from);
      return this.handleMenuOption(from, 'option_1');
    }
    return this.handleAssistandFlow(from, t, { botones: pregunta });
  }

  // ===========================================================================
  //  v3.5 · Pedido: confirmar, agregar, cambiar, recordatorios y adicionales
  // ===========================================================================

  /** Pedido del carrito que todavía no tiene los datos del Flow. */
  pedidoPendiente(to) {
    const s = obtenerSesion(to);
    return Boolean(s?.pedido && ['confirmar', 'datos'].includes(s.pedido.estado) && s.productos?.length);
  }

  /** Nombres y total de un carrito (los nombres salen de src/data/catalogo.js). */
  resumenCarrito(items) {
    const lineas = items.map((item) => {
      const nombre = nombrePorId[item.product_retailer_id] || item.product_retailer_id;
      if (!nombrePorId[item.product_retailer_id]) console.warn('[pedido] producto sin nombre en data/catalogo.js:', item.product_retailer_id);
      return `${nombre} x${item.quantity}`;
    });
    const monto = items.reduce((t, i) => t + (Number(i.item_price) || 0) * (Number(i.quantity) || 1), 0);
    return { pedidoStr: lineas.join('\n'), monto };
  }

  /** Carrito que llega del catálogo de WhatsApp ("Pedido del catálogo"). */
  async recibirCarrito(to, order) {
    const items = (order?.product_items ?? []).map((i) => ({
      product_retailer_id: String(i.product_retailer_id),
      quantity: Number(i.quantity) || 1,
      item_price: Number(i.item_price) || 0,
      currency: i.currency,
    }));
    if (!items.length) return;
    const s = sesion(to);

    if (!isWithinBusinessHours() && to !== '573161763710') {
      await whatsappService.sendMessage(to, `🌙 En este momento estamos cerrados. Recibimos pedidos ${negocio.horarioTexto()}.\nTu carrito queda guardado en WhatsApp 🛒: envíalo de nuevo cuando abramos 😊`);
      return;
    }

    // ¿Ya llenó el Flow hace poco? Puede ser un ADICIONAL a ese pedido.
    const p = s.pedido;
    if (p?.estado === 'enviado' && p.datos && Date.now() - (p.ultimoAt ?? p.enviadoAt ?? 0) < config.ADICIONAL_MINUTOS * 60000) {
      s.carritoNuevo = items;
      const { pedidoStr, monto } = this.resumenCarrito(items);
      await whatsappService.sendInteractiveButtons(to, `Recibí estos productos 🛒\n\n${pedidoStr}\n*Total:* ${cop(monto)}\n\n¿Son un *adicional* para el pedido que ya enviaste? (mismos datos de entrega y pago, sin volver a llenar el formulario)`.slice(0, 1024), [
        { type: 'reply', reply: { id: 'ad_si', title: 'Sí, es adicional' } },
        { type: 'reply', reply: { id: 'ad_no', title: 'Es un pedido nuevo' } },
      ]);
      return;
    }

    // ¿Tiene un pedido sin terminar? Se suma o se reemplaza (lo que haya elegido, o se le pregunta).
    if (this.pedidoPendiente(to)) {
      if (s.modoCarrito) {
        const modo = s.modoCarrito;
        s.modoCarrito = null;
        return this.aplicarCarrito(to, items, modo);
      }
      s.carritoNuevo = items;
      const nuevo = this.resumenCarrito(items);
      await whatsappService.sendInteractiveButtons(to, `Ya tienes un pedido sin terminar:\n\n${s.pedidoStr}\n\nY acabas de enviar:\n\n${nuevo.pedidoStr}\n\n¿Qué hago con estos productos?`.slice(0, 1024), [
        { type: 'reply', reply: { id: 'cart_sumar', title: 'Agregar al pedido' } },
        { type: 'reply', reply: { id: 'cart_reemplazar', title: 'Reemplazar pedido' } },
      ]);
      return;
    }
    return this.aplicarCarrito(to, items, 'nuevo');
  }

  /** Arma el pedido con el carrito (nuevo, sumado al anterior o reemplazándolo) y pide confirmarlo. */
  async aplicarCarrito(to, items, modo = 'nuevo') {
    const s = sesion(to);
    let lista = items;
    if (modo === 'agregar' && s.productos?.length) {
      const porId = new Map(s.productos.map((i) => [i.product_retailer_id, { ...i }]));
      for (const i of items) {
        const actual = porId.get(i.product_retailer_id);
        if (actual) actual.quantity = (Number(actual.quantity) || 0) + (Number(i.quantity) || 0);
        else porId.set(i.product_retailer_id, { ...i });
      }
      lista = [...porId.values()];
    }
    const { pedidoStr, monto } = this.resumenCarrito(lista);
    nuevoPedido(to, { productos: lista, pedidoStr, monto });
    const recordatorios = modo === 'nuevo' ? 0 : s.pedido?.recordatorios ?? 0;
    s.pedido = { estado: 'confirmar', creadoAt: Date.now(), recordatorios };
    s.carritoNuevo = null;
    s.modoCarrito = null;
    await this.pedirConfirmacion(to, { modo });
    this.programarRecordatorio(to);
  }

  /**
   * v3.10 (como BlackStationBot v3.11) · Siguiente paso del pedido (carrito o texto), en este orden:
   *   1. "¿Es para domicilio o para recoger?" (sin mostrar el subtotal todavía);
   *   2. "¿Alguna observación para la cocina?" (salvo que ya la haya dicho en el chat);
   *   3. resumen con el TOTAL (con el domicilio si es a domicilio) → Confirmar / Agregar más / Cambiar.
   */
  async pedirConfirmacion(to, { modo = 'nuevo', intro: antes = '' } = {}) {
    const s = sesion(to);
    if (!s.pedido) s.pedido = { estado: 'confirmar', creadoAt: Date.now(), recordatorios: 0 };
    const p = s.pedido;
    const d = datosDe(to);
    const intro = `${antes}${modo === 'agregar' ? '✅ Listo, lo agregué.\n\n' : modo === 'reemplazar' ? '✅ Listo, cambié tu pedido.\n\n' : ''}`;
    if (!['domicilio', 'restaurante'].includes(d.entrega)) {
      p.paso = 'entrega';
      await whatsappService.sendInteractiveButtons(to, `${intro}*Tu pedido* 🛒\n\n${s.pedidoStr}\n\n¿Es para *domicilio* o para *recoger* en el restaurante?`.slice(0, 1024), BOTONES_ENTREGA);
      return;
    }
    if (!d.obsListas && !this.observaciones(to).length) {
      p.paso = 'obs';
      const entrega = `${d.entrega === 'domicilio' ? `🛵 Para domicilio${d.direccion ? ` (${d.direccion})` : ''}` : '🏠 Para recoger en el restaurante'}${d.pago ? ` · pagas ${TEXTO_PAGO[d.pago] ?? d.pago}` : ''} 👌`;
      // Si acaba de agregar o cambiar algo, se le muestra cómo quedó el pedido.
      const lista = modo !== 'nuevo' ? `*Tu pedido* 🛒\n\n${s.pedidoStr}\n\n` : '';
      await whatsappService.sendInteractiveButtons(to, `${intro}${lista}${entrega}\n\n¿Tienes alguna *observación* para la cocina? ✍️\nEscríbela aquí (ej.: _sin cebolla_, _poca salsa_) o toca *Sin observaciones*.`.slice(0, 1024), BOTONES_OBS);
      return;
    }
    p.paso = 'confirmar';
    await whatsappService.sendInteractiveButtons(to, `${intro}${this.textoResumenPedido(to)}\n\n¿Está todo bien?`.slice(0, 1024), BOTONES_CONFIRMAR);
  }

  /** Resumen con el total: "Subtotal / Domicilio / *Total*" o solo "*Total*" si recoge. */
  textoResumenPedido(to) {
    const s = sesion(to);
    const d = datosDe(to);
    const subtotal = Number(s.datosPedido?.monto || 0);
    const conDomicilio = d.entrega === 'domicilio' && Number(negocio.domicilio) > 0;
    const lineas = ['*Tu pedido* 🛒', '', s.pedidoStr, ''];
    if (conDomicilio) lineas.push(`Subtotal: ${cop(subtotal)}`, `Domicilio: ${cop(negocio.domicilio)}`, `*Total: ${cop(subtotal + Number(negocio.domicilio))}*`);
    else lineas.push(`*Total: ${cop(subtotal)}*`);
    if (d.entrega === 'domicilio') lineas.push(`🛵 A domicilio${d.direccion ? ` (${d.direccion})` : ''}`);
    else if (d.entrega === 'restaurante') lineas.push('🏠 Recoges en el restaurante');
    if (d.pago) lineas.push(`💳 Pagas ${TEXTO_PAGO[d.pago] ?? d.pago}`);
    const obs = this.observaciones(to);
    if (obs.length) lineas.push(`📝 Observaciones: ${obs.join(' · ')}`);
    return lineas.join('\n');
  }

  /** v3.9: "📝 Anoté: a domicilio (Calle 10 # 9-133) · pagas en efectivo" (lo que el cliente ya dijo). */
  textoAnotado(to) {
    const d = datosDe(to);
    const partes = [];
    if (d.entrega === 'restaurante') partes.push('recoges en el restaurante');
    if (d.entrega === 'domicilio') partes.push(`a domicilio${d.direccion ? ` (${d.direccion})` : ''}`);
    if (d.pago) partes.push(`pagas ${TEXTO_PAGO[d.pago] ?? d.pago}`);
    return partes.length ? `\n📝 Anoté: ${partes.join(' · ')}` : '';
  }

  /**
   * v3.9: respuestas directas sobre el pedido en curso, sin pasar por la IA:
   *   · "¿y el valor?", "¿cuánto es?" → el total de su pedido (y las cuentas si ya lo envió con transferencia);
   *   · "pago por transferencia" / "paso a recoger" / "a domicilio a la calle…" (sin pedir un plato) → se anota y:
   *     pedido sin terminar → se le recuerda; pedido ya enviado → cuentas con el total.
   * Devuelve true si respondió.
   */
  async responderSobrePedido(to, t, anotados) {
    const s = sesion(to);
    const n = normalizar(t).replace(/[¿?¡!.,]/g, ' ').replace(/\s+/g, ' ').trim();
    const palabras = n.split(' ').filter(Boolean).length;
    const nombraPlato = hablaDePlatos(t);
    const pendiente = this.pedidoPendiente(to);
    const p = s.pedido;
    const enviado = p?.estado === 'enviado' && Date.now() - (p.ultimoAt ?? p.enviadoAt ?? 0) < 3 * 3600 * 1000;
    const preguntaTotal = palabras <= 8 && !nombraPlato && /\b(valor|total|cuanto (es|seria|serian|queda|quedaria|me sale|sale|debo|le debo|te debo|pago|toca|hay que pagar)|cuanto (vale|cuesta) (todo|el pedido|en total|mi pedido))\b/.test(n);
    const d = datosDe(to);

    if (preguntaTotal && (pendiente || enviado)) {
      if (enviado) {
        await whatsappService.sendMessage(to, `El total de tu pedido es *${cop(s.datosPedido?.monto)}* 🧾\n\n${s.pedidoStr}`);
        if ((p.datos?.pago ?? d.pago) === 'Transferencia') await whatsappService.sendMessage(to, `${CUENTAS_BANCARIAS}\n\nCuando transfieras, envíanos la captura del comprobante 😊`);
        return true;
      }
      // v3.10: el total depende de domicilio / recoger: si aún no lo sabemos, se pregunta primero.
      if (p.estado === 'confirmar') {
        if (!['domicilio', 'restaurante'].includes(d.entrega)) { await this.pedirConfirmacion(to, { intro: 'Te digo el total apenas me digas cómo lo recibes 😊\n\n' }); return true; }
        if (p.paso !== 'confirmar') {
          const sub = Number(s.datosPedido?.monto || 0);
          const total = d.entrega === 'domicilio' ? sub + Number(negocio.domicilio || 0) : sub;
          await this.pedirConfirmacion(to, { intro: `El total de tu pedido es *${cop(total)}*${d.entrega === 'domicilio' ? ' (con domicilio)' : ''} 🧾\n\n` });
          return true;
        }
        await whatsappService.sendInteractiveButtons(to, `${this.textoResumenPedido(to)}\n\n¿Lo confirmamos?`.slice(0, 1024), BOTONES_CONFIRMAR);
      } else {
        const resumen = `Tu pedido va así 🧾\n\n${this.textoResumenPedido(to)}`;
        await whatsappService.sendMessage(to, resumen);
        await this.menuPedido(to, { header: '¿Seguimos con tu pedido? 😊', body: 'Solo falta que llenes tus datos de entrega y pago. Toca *Pedido* 👇' });
      }
      return true;
    }

    if (!Object.keys(anotados).length || nombraPlato || palabras > 18) return false;
    const partes = [];
    if (anotados.entrega === 'restaurante') partes.push('recoges en el restaurante');
    if (anotados.entrega === 'domicilio') partes.push(`es a domicilio${anotados.direccion ? ` (${anotados.direccion})` : ''}`);
    if (anotados.pago) partes.push(`pagas ${TEXTO_PAGO[anotados.pago] ?? anotados.pago}`);
    const anote = `Listo, anoté que ${partes.join(' y ')} 👌`;
    if (enviado) {
      if (anotados.pago === 'Transferencia') { await whatsappService.sendMessage(to, `${anote}\nEl total es *${cop(s.datosPedido?.monto)}*.\n\n${CUENTAS_BANCARIAS}\n\nCuando transfieras, envíanos la captura del comprobante 😊`); return true; }
      await whatsappService.sendMessage(to, `${anote}. Ya se lo aviso al restaurante 😊`);
      return true;
    }
    if (pendiente) {
      await whatsappService.sendMessage(to, anote);
      // v3.10: le estábamos pidiendo los datos por el chat → seguimos (o se envía el pedido).
      if (config.PEDIDO_SIN_FLOW && p.estado === 'datos' && p.pidiendo) { await this.completarSinFlow(to); return true; }
      await this.recordarPedido(to);
      return true;
    }
    await whatsappService.sendMessage(to, `${anote}\n¿Qué te gustaría pedir? Escribe el plato o toca *Pedir* 😊`);
    return true;
  }

  /** Confirmó: se manda el Flow de datos (entrega y pago). */
  async confirmarPedido(to) {
    const s = sesion(to);
    if (!this.pedidoPendiente(to)) {
      await whatsappService.sendMessage(to, 'No encontré un pedido pendiente 🤔. Arma tu carrito 🛒 y envíalo, por favor.');
      return;
    }
    s.pedido.estado = 'datos';
    await this.menuPedido(to);
    this.programarRecordatorio(to);
  }

  /** "Agregar más" / "Cambiar pedido": el próximo carrito se suma o reemplaza sin preguntar. */
  async prepararCarrito(to, modo) {
    const s = sesion(to);
    if (!this.pedidoPendiente(to)) {
      await whatsappService.sendMessage(to, 'No encontré un pedido pendiente 🤔. Arma tu carrito 🛒 y envíalo, por favor.');
      return;
    }
    s.modoCarrito = modo;
    // v3.11: "Agregar más" ya no repite toda la carta: se le pregunta qué quiere y se le muestra solo eso
    // (carrusel o la carta de esa categoría). La carta completa solo sale si aún no la vio en este turno.
    if (modo === 'agregar') {
      await this.ofrecerMas(to);
    } else {
      await whatsappService.sendMessage(to, 'Claro 👌 Arma tu carrito 🛒 con el pedido como lo quieres y envíalo: reemplazo el anterior.\n\n💡 En el carrito puedes cambiar cantidades o quitar productos antes de enviarlo. También puedes escribirme cómo lo quieres.');
      if (!this.menuYaVisto(to)) { await this.menuCarta(to); await this.menuCarta2(to); }
    }
    this.programarRecordatorio(to);
  }

  /** Respuesta a "¿Agregar o reemplazar?" / "¿Es adicional?" sobre el último carrito. */
  async usarCarritoNuevo(to, modo) {
    const s = sesion(to);
    if (!s.carritoNuevo?.length) {
      await whatsappService.sendMessage(to, 'No encontré los productos 🤔. Envía el carrito de nuevo, por favor.');
      return;
    }
    if (modo === 'nuevo') s.pedido = null; // pedido nuevo (el anterior ya se envió)
    return this.aplicarCarrito(to, s.carritoNuevo, modo);
  }

  /** ADICIONAL a un pedido ya enviado: mismos datos del Flow, sin domicilio otra vez. */
  async procesarAdicional(to) {
    const s = sesion(to);
    const prev = s.pedido?.datos;
    const items = s.carritoNuevo;
    if (!prev || !items?.length) {
      await whatsappService.sendMessage(to, 'No encontré tu pedido anterior 🤔. Envía el carrito de nuevo y lo tomamos como un pedido nuevo.');
      return;
    }
    const { pedidoStr, monto } = this.resumenCarrito(items);
    const datos = { ...prev, recomendacion: [prev.recomendacion, 'ADICIONAL al pedido anterior'].filter(Boolean).join(' · ') };
    this.completeHiring(`➕ ADICIONAL\n${pedidoStr}`, datos, to);   // Google Sheets
    this.completeOrder(items, datos, { adicional: true });          // Loggro (sin domicilio)
    const response = await this.cobrarPedido(to, { monto, datos: prev, domicilioIncluido: true }, `➕ *Adicional:*\n${pedidoStr}`, { adicional: true });
    if (response) await whatsappService.sendMessage(to, response);
    s.pedido.ultimoAt = Date.now();
    s.carritoNuevo = null;
  }

  /** El cliente llenó el Flow (pantalla SUMMARY): el pedido quedó enviado. Lo llama flow.js. */
  pedidoEnviado(numero, data) {
    const s = sesion(numero);
    s.pedido = { ...(s.pedido ?? {}), estado: 'enviado', enviadoAt: Date.now(), ultimoAt: Date.now(), datos: { ...data } };
    s.modoCarrito = null;
    s.ultimaTarjeta = null;
    s.dupPendiente = null;
    // v3.10: el próximo pedido vuelve a preguntar entrega y observaciones (las de este ya van en los datos).
    olvidar(numero, 'observaciones', 'obsListas', 'entrega');
    this.cancelarEnvioAuto(numero);
    clearTimeout(temporizadores.get(numero));
    temporizadores.delete(numero);
  }

  async cancelarPedido(to) {
    const s = sesion(to);
    s.pedido = null;
    s.productos = [];
    s.pedidoStr = '';
    s.modoCarrito = null;
    s.carritoNuevo = null;
    s.dupPendiente = null;
    olvidar(to, 'observaciones', 'obsListas', 'entrega'); // v3.10
    this.cancelarEnvioAuto(to);
    clearTimeout(temporizadores.get(to));
    temporizadores.delete(to);
    await whatsappService.sendMessage(to, 'Listo, cancelé tu pedido 👍. Cuando quieras, escribe *pedir* y te muestro la carta.');
  }

  /**
   * Recordatorio del pedido sin terminar: automático (cada RECORDATORIO_PEDIDO_MIN,
   * máx. RECORDATORIO_PEDIDO_MAX veces) o justo después de responderle una pregunta.
   */
  async recordarPedido(to, { automatico = false } = {}) {
    const s = obtenerSesion(to);
    if (!s || !this.pedidoPendiente(to)) return false;
    const p = s.pedido;
    if (!automatico && p.ultimoRecordatorioAt && Date.now() - p.ultimoRecordatorioAt < 60 * 1000) return false; // no repetir en ráfaga
    p.ultimoRecordatorioAt = Date.now();
    if (automatico) p.recordatorios = (p.recordatorios ?? 0) + 1;
    const ultimo = automatico && p.recordatorios >= config.RECORDATORIO_PEDIDO_MAX;
    const cierre = ultimo ? '\n\nSi ya no lo quieres, escribe *cancelar*.' : '';
    if (p.estado === 'confirmar' && p.paso && p.paso !== 'confirmar') {
      // v3.10: seguía en "¿domicilio o recoger?" / "¿alguna observación?": se le vuelve a preguntar.
      await this.pedirConfirmacion(to, { intro: `${automatico ? '⏰ ' : ''}Tu pedido sigue esperando 🛒${cierre ? ` (${cierre.trim()})` : ''}\n\n` });
    } else if (p.estado === 'confirmar') {
      const texto = `${automatico ? '⏰ ' : ''}Tu pedido sigue esperando 🛒\n\n${this.textoResumenPedido(to)}\n\n¿Lo confirmamos?${cierre}`;
      await whatsappService.sendInteractiveButtons(to, texto.slice(0, 1024), BOTONES_CONFIRMAR);
    } else if (config.PEDIDO_SIN_FLOW && (ultimo || p.pidiendo)) {
      // v3.10: último recordatorio (o ya le estábamos pidiendo un dato): sin el formulario.
      await this.recordarSinFlow(to, { automatico, cierre });
    } else {
      await this.menuPedido(to, {
        header: automatico ? '⏰ ¿Seguimos con tu pedido?' : '¿Seguimos con tu pedido? 😊',
        body: `Solo falta que llenes tus datos de entrega y pago. Toca *Pedido* 👇${cierre}`,
      });
      // v3.10: si nos falta algún dato para poder enviarlo sin el formulario, se pregunta aquí mismo.
      if (config.PEDIDO_SIN_FLOW && automatico) {
        const falta = this.faltanSinFlow(to)[0];
        if (falta) await this.pedirDatoSinFlow(to, falta, { intro: 'O si prefieres, respóndeme aquí 👇\n\n' });
      }
    }
    if (automatico) this.programarRecordatorio(to);
    return true;
  }

  // ===========================================================================
  //  v3.10 · Observaciones para la cocina (como BlackStationBot v3.11)
  // ===========================================================================

  observaciones(to) {
    const o = datosDe(to).observaciones;
    return Array.isArray(o) ? o : [];
  }

  anotarObservaciones(to, nuevas) {
    const lista = [...this.observaciones(to)];
    for (const o of nuevas) if (o && !lista.some((x) => normalizar(x) === normalizar(o))) lista.push(o);
    recordar(to, { observaciones: lista.slice(-8), obsListas: true });
    return lista;
  }

  /** Datos del Flow + las observaciones del chat que no estén en Recomendaciones (llegan a Loggro, Sheets y al aviso). */
  conObservaciones(numero, data) {
    const obs = this.observaciones(numero);
    if (!obs.length || !data) return data;
    const rec = String(data.recomendacion ?? '').trim();
    const faltan = obs.filter((o) => !normalizar(rec).includes(normalizar(o)));
    if (!faltan.length) return data;
    return { ...data, recomendacion: [rec, ...faltan].filter(Boolean).join(' · ') };
  }

  /**
   * Antes del resto de la conversación: respuesta a "¿es la misma?", pasos del pedido (entrega,
   * observación, datos que faltan sin el formulario) y observaciones en cualquier mensaje.
   * Devuelve { atendido, texto } — texto: lo que queda del mensaje para seguir.
   */
  async atenderPasoYObservaciones(from, texto) {
    const s = sesion(from);
    const p = s.pedido;
    const pendiente = this.pedidoPendiente(from);
    const t = String(texto ?? '').trim();
    const n = normalizar(t).replace(/[¿?¡!.,]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t) return { atendido: false, texto: t };
    // "¿Es la misma o quieres otra más?" → "es una sola", "la misma", "otra".
    if (s.dupPendiente) {
      const r = Date.now() - s.dupPendiente.at < 30 * 60000 ? respuestaDuplicado(t) : null;
      if (r) { await this.resolverDuplicado(from, r); return { atendido: true }; }
      s.dupPendiente = null;
    }
    // v3.11: "confirmo", "así está bien", "envíalo" → el pedido se envía con los datos que ya dio
    // (o se le piden por el chat los que falten). "sí", "ok", "listo" valen justo después del resumen.
    if (esConfirmacion(t, { debil: pendiente && p?.estado === 'confirmar' && p?.paso === 'confirmar' })) {
      await this.confirmarPorTexto(from, t);
      return { atendido: true };
    }
    // "no lo confirmes todavía", "espera", "ya te confirmo" → queda pendiente (no es una observación).
    if (pendiente && esperarConfirmacion(t)) {
      await whatsappService.sendMessage(from, 'Listo 👌 Tu pedido queda pendiente. Cuando quieras, escríbeme *confirmo* y lo envío a la cocina 😊');
      return { atendido: true };
    }
    // Datos pedidos por el chat cuando no llenó el formulario: nombre y dirección.
    if (pendiente && p?.estado === 'datos' && p.pidiendo === 'nombre') {
      const nombre = this.nombreEnTexto(t);
      if (nombre) { recordar(from, { nombre }); await this.completarSinFlow(from); return { atendido: true }; }
    }
    if (pendiente && p?.estado === 'datos' && p.pidiendo === 'direccion' && !/[¿?]/.test(t) && !esCancelar(t)) {
      // Dirección reconocida ("Calle 5 # 3-20 barrio Centro") o, si no es un plato, el texto tal cual ("frente al parque").
      const dir = direccionEnTexto(t) ?? (!hablaDePlatos(t) && t.length >= 6 && t.split(/\s+/).length <= 25 ? t.replace(/\s+/g, ' ').replace(/[.!]+$/, '').trim() : null);
      if (dir) { recordar(from, { direccion: dir.slice(0, 150), entrega: 'domicilio' }); await this.completarSinFlow(from); return { atendido: true }; }
    }
    if (pendiente && (p?.paso === 'entrega' || (p?.estado === 'datos' && p.pidiendo === 'entrega'))) {
      const e = /^(a |para |por )?(domicilio|domi|que me lo traigan|traerlo|envio)( por favor| porfa)?$/.test(n) ? 'domicilio'
        : /^(para |a )?(recoger|recogerlo|recogerla|llevar|para llevar|restaurante|en el restaurante|alla|alli|en el local|comer alla|comer en el restaurante|paso yo|yo paso|lo recojo|la recojo|paso a recogerlo|paso a recogerla)( por favor| porfa)?$/.test(n) ? 'restaurante' : null;
      if (e) { recordar(from, { entrega: e }); await (p.estado === 'datos' ? this.completarSinFlow(from) : this.pedirConfirmacion(from)); return { atendido: true }; }
    }
    let { observaciones, resto } = observacionesEnTexto(t);
    if (observaciones.length) {
      const queda = resto && resto.split(' ').length > 1 && (hablaDePlatos(resto) || Object.keys(datosEnTexto(resto)).length);
      if (!queda) {
        // "que la papa venga bien dorada": si lo que sobra no es relleno, se anota la frase completa.
        const relleno = /^(?:(?:y|e|pero|que|la|lo|las|los|el|me|nos|le|quiero|quisiera|queremos|por favor|porfa|porfavor|gracias|ah|ahh|ok|bueno|veci|vecino|vecina|amigo|amiga|senor|senora|señor|señora|eso si|eso|todo|toda|todos|si|sí|para|mi|pedido|orden|ojo|recuerda|recuerden|porfis|please|pls|una|un|observacion|recomendacion|:)\s*)*$/;
        if (resto && !relleno.test(normalizar(resto).replace(/[.,!¡¿?]/g, ' ').replace(/\s+/g, ' ').trim()) && t.split(/\s+/).length <= 25) {
          const frase = t.replace(/\s+/g, ' ').replace(/[.!]+$/, '').trim();
          observaciones = [frase.charAt(0).toUpperCase() + frase.slice(1)];
        }
        this.anotarObservaciones(from, observaciones);
        await this.responderObservacion(from, observaciones);
        return { atendido: true };
      }
      this.anotarObservaciones(from, observaciones);
      return { atendido: false, texto: resto };
    }
    if (pendiente && p?.paso === 'obs') {
      if (sinObservaciones(t)) { recordar(from, { obsListas: true }); await this.pedirConfirmacion(from); return { atendido: true }; }
      if (/^(si|sii+|claro|si señor|si senor|si tengo|si,? tengo una|tengo una|una cosa|si,? una)$/.test(n)) {
        await whatsappService.sendInteractiveButtons(from, 'Claro 😊 Escríbeme tu observación para la cocina ✍️', BOTONES_OBS);
        return { atendido: true };
      }
      const palabras = n.split(' ').filter(Boolean).length;
      const pregunta = /^(y\s+)?(que|cual|cuales|cuanto|cuanta|cuando|donde|como|por que|porque|a que hora|hay|tienen|tiene|el valor|valor|total|precio|me (dices|das) el (valor|total))\b/.test(n)
        || /\b(valor|total|precio|cuanto|demora|demoran|tarda|tardan|horario|ubicacion|nequi|daviplata|transferencia|efectivo|pse)\b/.test(n);
      const esOtraCosa = pregunta || /^(con (mucho )?gusto|muchas gracias|mil gracias|gracias|vale|bueno|dale|listo|ok|okey|perfecto|super|genial)\b/.test(n) || hablaDePlatos(t) || esCancelar(t) || esCortesia(t) || /[¿?]/.test(t)
        || Object.keys(datosEnTexto(t)).length || /\b(carta|menu)\b/.test(n) || palabras > 25 || /^(asesor|ayuda|ubicacion|cancelar|reservar|reserva)$/.test(n);
      if (!esOtraCosa) {
        const obs = t.replace(/\s+/g, ' ').replace(/[.!]+$/, '').trim();
        this.anotarObservaciones(from, [obs.charAt(0).toUpperCase() + obs.slice(1)]);
        await this.responderObservacion(from, [obs]);
        return { atendido: true };
      }
    }
    return { atendido: false, texto: t };
  }

  /** "📝 Anoté para la cocina: …" y sigue el pedido donde iba. */
  async responderObservacion(to, obs) {
    const s = sesion(to);
    const p = s.pedido;
    const anote = `📝 Anoté para la cocina: *${obs.join(' · ')}*`;
    const enviado = p?.estado === 'enviado' && Date.now() - (p.ultimoAt ?? p.enviadoAt ?? 0) < 3 * 3600 * 1000;
    if (this.pedidoPendiente(to)) {
      if (p.estado === 'datos') {
        await whatsappService.sendMessage(to, `${anote} 👌`);
        await this.menuPedido(to, { header: 'Tu formulario actualizado 📝', body: 'Ya incluye tu observación. Toca *Pedido* para terminar 👇' });
        return;
      }
      return this.pedirConfirmacion(to, { intro: `${anote} 👌\n\n` });
    }
    if (enviado) {
      await whatsappService.sendMessage(to, `${anote}\n\nComo tu pedido ya fue enviado a la cocina, escríbele ya mismo a un asesor para que la tengan en cuenta 👇`);
      await this.sendContact(to);
      return;
    }
    await whatsappService.sendMessage(to, `${anote} 👌\nLa tendremos en cuenta en tu pedido. ¿Qué te gustaría pedir? 😊`);
  }

  // ===========================================================================
  //  v3.10 · Pedido escrito sin carrito (como BlackStationBot v3.11 y v3.13)
  // ===========================================================================

  /**
   * Precio de un producto: manual (data/catalogo.js), CSV de Meta, catálogo de Meta en línea o
   * la lista "Catálogo de productos" del CRM. null si no se sabe (el producto se muestra en tarjeta).
   */
  async precioDe(to, id, nombre) {
    const local = precios[nombre] ?? precioCsv(id);
    if (local) return local;
    try {
      const r = await searchProducts(to, nombre, { limit: 10 });
      const p = r?.items?.find((x) => String(x.id) === String(id));
      const v = Number(p?.price);
      return Number.isFinite(v) && v > 0 ? v : null;
    } catch { return null; }
  }

  /**
   * "me envías una clasic burger para el hotel… pago efectivo", "me regalas 2 perros suizos",
   * "me puedes vender una" (después de una tarjeta). Los productos exactos (con precio conocido) entran
   * al pedido como si hubiera enviado el carrito; lo dudoso o sin precio se muestra en tarjetas.
   * Si el plato ya está en el pedido → "¿Es la misma o quieres otra más?". true si lo atendió.
   */
  async pedidoPorTexto(from, t, { pregunta }) {
    const s = sesion(from);
    const compra = esCompra(t);
    if ((/[¿?]/.test(t) && !compra) || (pregunta && !compra)) return false;
    if (/\b(cuanto|precio|valor|que trae|que lleva|ingredientes|recomiendas|recomienda)\b/.test(normalizar(t))) return false;
    let { items, dudosos } = productosEnTexto(t);
    if (!items.length && !dudosos.length && compra) {
      const u = s.ultimaTarjeta;
      if (u && Date.now() - u.at < 30 * 60000 && /\b(una|uno|esa|ese|esta|este|la|lo|vender|vendes|venden|damela|mandamela|pidemela)\b/.test(normalizar(t)) && nombrePorId[u.id]) {
        const cant = /\b(dos|2)\b/.test(normalizar(t)) ? 2 : /\b(tres|3)\b/.test(normalizar(t)) ? 3 : 1;
        items = [{ id: u.id, nombre: nombrePorId[u.id], cantidad: cant, precio: null }];
      }
    }
    if (!items.length || !compra) return false;
    s.ultimaTarjeta = null;
    // ¿Ya está en el pedido? → "¿Es la misma o quieres otra más?" (no se suma sin preguntar).
    if (this.pedidoPendiente(from)) {
      const repetidos = items.filter((i) => (s.productos ?? []).some((x) => String(x.product_retailer_id) === String(i.id)));
      if (repetidos.length) { await this.preguntarDuplicado(from, t, items, repetidos); return true; }
    }
    // Precio de cada producto; los que no tienen precio conocido van en tarjeta (se agregan por el carrito).
    for (const i of items) if (!i.precio) i.precio = await this.precioDe(from, i.id, i.nombre);
    const sinPrecio = items.filter((i) => !i.precio);
    items = items.filter((i) => i.precio);
    if (!items.length) {
      const { tarjetas } = await buscarPlatos(from, t);
      if (!tarjetas.length) return false;
      await enviarTarjetas(from, tarjetas, t);
      return true;
    }
    const elecciones = this.eleccionesDe(t, items);
    if (elecciones.length) this.anotarObservaciones(from, elecciones);
    const product_items = items.map((i) => ({ product_retailer_id: i.id, quantity: i.cantidad, item_price: i.precio, currency: 'COP' }));
    if (this.pedidoPendiente(from)) s.modoCarrito = 'agregar';
    await this.recibirCarrito(from, { product_items });
    const pendientes = [...sinPrecio.map((i) => i.nombre), ...dudosos];
    if (pendientes.length) {
      const { tarjetas } = await buscarPlatos(from, pendientes[0]);
      if (tarjetas.length) {
        if (this.pedidoPendiente(from)) s.modoCarrito = 'agregar';
        await enviarTarjetas(from, tarjetas, pendientes[0], { cuerpo: '¿Cuál quieres de estas? 👇 Agrégala al carrito 🛒 y la sumo a tu pedido' });
      }
    }
    return true;
  }

  /** "Una clasic burger con papas a la francesa": la parte "con…" como observación (si el plato la tiene). */
  eleccionesDe(t, items) {
    if (!tieneConector(t)) return [];
    const out = [];
    for (const i of items) {
      const m = String(t).match(/\b(s[oó]lo con|solamente con|pero con|que sea con|que venga con|con|en vez de|en lugar de)\b.*$/i);
      if (!m) continue;
      // ("una hamburguesa con una limonada" ya se separó en dos productos; lo que queda tras "con" es del plato.)
      const frase = fraseEleccion(t, '');
      if (frase && frase.split(/\s+/).length >= 2) out.push(`${i.nombre} ${frase}`);
    }
    return out;
  }

  /** "Ya tienes *Clasic Burger x1* en tu pedido. ¿Es la misma o quieres otra más?" */
  async preguntarDuplicado(to, t, items, repetidos) {
    const s = sesion(to);
    const actual = (id) => (s.productos ?? []).filter((p) => String(p.product_retailer_id) === String(id)).reduce((a, p) => a + (Number(p.quantity) || 0), 0);
    const obs = {};
    if (tieneConector(t)) for (const i of items) { const f = fraseEleccion(t, ''); if (f && /^(s[oó]lo |solamente |pero |que sea |que venga )?(con|sin|en vez|en lugar)\b/i.test(f)) obs[i.id] = f; }
    const dup = repetidos.map((i) => ({ id: i.id, nombre: i.nombre, cantidad: i.cantidad, actual: actual(i.id) }));
    s.dupPendiente = { items, dup, obs, at: Date.now() };
    const d0 = dup[0];
    const lista = dup.map((d) => `*${d.nombre} x${d.actual}*`).join(', ');
    const mas = d0.cantidad > 1 ? `*${d0.cantidad} más*` : '*otra más*';
    const nota = dup.filter((d) => obs[d.id]).map((d) => `\n\n📝 Si es la misma, le anoto a la cocina: *${d.nombre} ${obs[d.id]}*.`).join('');
    const botones = [
      { type: 'reply', reply: { id: 'dup_misma', title: 'Es la misma ✅' } },
      { type: 'reply', reply: { id: 'dup_otra', title: (d0.cantidad > 1 ? `Agregar ${d0.cantidad} más ➕` : 'Quiero otra más ➕').slice(0, 20) } },
    ];
    if (dup.length === 1 && d0.cantidad > d0.actual) botones.push({ type: 'reply', reply: { id: 'dup_total', title: `Que sean ${d0.cantidad} en total`.slice(0, 20) } });
    await whatsappService.sendInteractiveButtons(to, `Ya tienes ${lista} en tu pedido 🛒\n¿Es *la misma* o quieres ${mas}?${nota}`.slice(0, 1024), botones);
  }

  /** Respuesta a la pregunta del plato repetido: 'misma' | 'otra' | 'total'. */
  async resolverDuplicado(to, resp) {
    const s = sesion(to);
    const dp = s.dupPendiente;
    s.dupPendiente = null;
    if (!dp || !this.pedidoPendiente(to)) return whatsappService.sendMessage(to, SIN_PEDIDO);
    const esDup = (id) => dp.dup.some((d) => String(d.id) === String(id));
    const obs = [];
    const agregar = [];
    for (const i of dp.items) {
      const frase = dp.obs[i.id];
      if (!esDup(i.id)) { agregar.push(i); if (frase) obs.push(`${i.nombre} ${frase}`); continue; }
      if (resp === 'otra') { agregar.push(i); if (frase) obs.push(`${i.cantidad > 1 ? `Las ${i.cantidad}` : 'La'} ${i.nombre} adicional ${frase}`); }
      else if (frase) obs.push(`${i.nombre} ${frase}`);
    }
    if (obs.length) this.anotarObservaciones(to, obs);
    // Precio: el del pedido (vino del carrito) o el conocido.
    for (const i of agregar) if (!i.precio) i.precio = (s.productos ?? []).find((x) => String(x.product_retailer_id) === String(i.id))?.item_price ?? await this.precioDe(to, i.id, i.nombre);
    const aItem = (i) => ({ product_retailer_id: i.id, quantity: i.cantidad, item_price: i.precio, currency: 'COP' });
    if (resp === 'total') {
      const lista = (s.productos ?? []).map((p) => {
        const d = dp.dup.find((x) => String(x.id) === String(p.product_retailer_id));
        return d ? { ...p, quantity: d.cantidad } : { ...p };
      });
      return this.aplicarCarrito(to, [...lista, ...agregar.filter((i) => i.precio).map(aItem)], 'reemplazar');
    }
    const conPrecio = agregar.filter((i) => i.precio);
    if (conPrecio.length) { s.modoCarrito = 'agregar'; return this.recibirCarrito(to, { product_items: conPrecio.map(aItem) }); }
    if (obs.length) return this.responderObservacion(to, obs);
    if (s.pedido?.estado === 'datos') {
      await whatsappService.sendMessage(to, '👌 Listo, tu pedido sigue igual.');
      return this.menuPedido(to, { header: '¿Seguimos con tu pedido? 😊', body: 'Solo falta que llenes tus datos de entrega y pago. Toca *Pedido* 👇' });
    }
    return this.pedirConfirmacion(to, { intro: '👌 Listo, tu pedido sigue igual.\n\n' });
  }

  // ===========================================================================
  //  v3.10 · Pedido sin el formulario (como BlackStationBot v3.12)
  // ===========================================================================
  //
  //  Confirmó → Flow → 1er recordatorio (Flow + "o respóndeme aquí" con lo que falte) → último
  //  recordatorio: con nombre, celular, entrega (+ dirección si es a domicilio) y pago → resumen +
  //  "Enviar así / Llenar formulario" y "si en N min no lo llenas, lo enviamos así" → se envía solo.
  //  Si falta algo, se pide por el chat y, apenas responde lo último, el pedido se envía.

  /** Datos del pedido como los manda el Flow (name, phone, address, pago, recomendacion). */
  datosSinFlow(to) {
    const s = sesion(to);
    const d = datosDe(to);
    const parcial = s.pedido?.flowParcial ?? {}; // si alcanzó a llenar la 1ª pantalla del formulario
    const dirParcial = String(parcial.address ?? '').trim();
    const entrega = parcial.name ? (dirParcial ? 'domicilio' : 'restaurante') : d.entrega;
    const data = {
      name: String(parcial.name || d.nombre || '').trim(),
      phone: String(parcial.phone || telefonoLocal(to)).trim(),
      address: entrega === 'domicilio' ? (dirParcial || d.direccion || '') : '',
      pago: PAGOS.includes(parcial.pago) ? parcial.pago : PAGOS.includes(d.pago) ? d.pago : '',
      recomendacion: String(parcial.recomendacion || '').trim(),
      porChat: true,
    };
    data.entrega = ['domicilio', 'restaurante'].includes(entrega) ? entrega : '';
    return this.conObservaciones(to, data);
  }

  /** Lo que falta: 'entrega' | 'direccion' | 'pago' | 'nombre'. */
  faltanSinFlow(to) {
    const d = this.datosSinFlow(to);
    return [!d.entrega && 'entrega', d.entrega === 'domicilio' && !d.address && 'direccion', !d.pago && 'pago', !d.name && 'nombre'].filter(Boolean);
  }

  async pedirDatoSinFlow(to, dato, { intro = '' } = {}) {
    const p = sesion(to).pedido;
    if (p) p.pidiendo = dato;
    if (dato === 'entrega') return whatsappService.sendInteractiveButtons(to, `${intro}¿Tu pedido es para *domicilio* o para *recoger* en el restaurante?`.slice(0, 1024), BOTONES_ENTREGA.slice(0, 2));
    if (dato === 'direccion') return whatsappService.sendMessage(to, `${intro}¿A qué *dirección* te lo llevamos? 📍 (con barrio o punto de referencia)`);
    if (dato === 'pago') return whatsappService.sendInteractiveButtons(to, `${intro}¿Cómo vas a pagar? 💳`.slice(0, 1024), BOTONES_PAGO);
    return whatsappService.sendMessage(to, `${intro}¿A nombre de quién va el pedido? ✍️`);
  }

  async recordarSinFlow(to, { automatico = false, cierre = '' } = {}) {
    const p = sesion(to).pedido;
    const falta = this.faltanSinFlow(to)[0];
    if (falta) {
      await this.pedirDatoSinFlow(to, falta, { intro: `${automatico ? '⏰ ' : ''}Tu pedido sigue esperando 🛒\n\nSi prefieres no llenar el formulario, respóndeme aquí y envío tu pedido 😊\n\n` });
      return;
    }
    if (!automatico && !p?.pidiendo) return;
    const min = config.RECORDATORIO_PEDIDO_MIN;
    await whatsappService.sendInteractiveButtons(to, `${automatico ? '⏰ ' : ''}Aún no has llenado el formulario 📝. Tenemos estos datos:\n\n${this.textoDatosSinFlow(to)}\n\nSi en *${min} minutos* no llenas el formulario, enviamos tu pedido así a la cocina 👨‍🍳 (o toca *Enviar así* ahora).${cierre}`.slice(0, 1024), BOTONES_SIN_FLOW);
    if (automatico) this.programarEnvioAuto(to);
  }

  textoDatosSinFlow(to) {
    const s = sesion(to);
    const d = this.datosSinFlow(to);
    const sub = Number(s.datosPedido?.monto || 0);
    const dom = d.entrega === 'domicilio' ? Number(negocio.domicilio || 0) : 0;
    return [
      '*Tu pedido* 🛒', '', s.pedidoStr, '',
      `*Total: ${cop(sub + dom)}*${dom ? ' (con domicilio)' : ''}`,
      `👤 ${d.name}`,
      `📱 ${d.phone}`,
      d.entrega === 'domicilio' ? `🛵 A domicilio: ${d.address}` : '🏠 Recoges en el restaurante',
      `💳 ${TEXTO_PAGO[d.pago] ? `Pagas ${TEXTO_PAGO[d.pago]}` : d.pago}`,
      ...(d.recomendacion ? [`📝 ${d.recomendacion}`] : []),
    ].join('\n');
  }

  async completarSinFlow(to) {
    const p = sesion(to).pedido;
    if (!this.pedidoPendiente(to) || p?.estado !== 'datos') return this.recordarPedido(to);
    const falta = this.faltanSinFlow(to)[0];
    if (falta) return this.pedirDatoSinFlow(to, falta);
    return this.enviarPedidoSinFlow(to);
  }

  /** Envía el pedido con los datos del chat: Sheets, comanda en Loggro, aviso al negocio y cobro. */
  async enviarPedidoSinFlow(to, { automatico = false } = {}) {
    const s = sesion(to);
    const p = s.pedido;
    this.cancelarEnvioAuto(to);
    if (!this.pedidoPendiente(to) || p?.estado !== 'datos') return false;
    if (this.faltanSinFlow(to).length) { await this.completarSinFlow(to); return false; }
    if (!isWithinBusinessHours() && to !== '573161763710') {
      await whatsappService.sendMessage(to, `🌙 Ya cerramos y tu pedido no alcanzó a enviarse a la cocina 😔. Recibimos pedidos ${negocio.horarioTexto()}.`);
      return false;
    }
    const data = this.datosSinFlow(to);
    delete data.entrega;
    const resumen = this.textoDatosSinFlow(to);
    s.datosPedido = { ...(s.datosPedido ?? {}), datos: data };
    this.completeHiring(s.pedidoStr, data, to);  // Google Sheets
    this.completeOrder(s.productos, data);        // comanda en Loggro
    this.pedidoEnviado(to, data);
    s.pedido.porChat = true;
    console.log(`[pedido] ${to}: enviado sin formulario (${automatico ? 'automático' : 'respondió por el chat'})`);
    await whatsappService.sendMessage(to, `✅ ${automatico ? 'Como no llenaste el formulario, enviamos' : 'Listo, enviamos'} tu pedido a la cocina con estos datos:\n\n${resumen}`.slice(0, 4096));
    await this.respFlow(to, 'SUMMARY', null, s.datosPedido, s.pedidoStr); // domicilio, aviso al negocio, PSE o cuentas
    return true;
  }

  programarEnvioAuto(to) {
    this.cancelarEnvioAuto(to);
    const p = obtenerSesion(to)?.pedido;
    if (!p) return;
    const t = setTimeout(() => {
      autoEnvios.delete(to);
      if (obtenerSesion(to)?.pedido !== p) return; // cambió el pedido
      this.enviarPedidoSinFlow(to, { automatico: true }).catch((error) => {
        console.error('[pedido] no se pudo enviar el pedido sin formulario:', error.message);
        reportarFalla(error, { to, step: 'enviar el pedido sin formulario' });
      });
    }, config.RECORDATORIO_PEDIDO_MIN * 60 * 1000);
    t.unref?.();
    autoEnvios.set(to, t);
  }

  cancelarEnvioAuto(to) {
    clearTimeout(autoEnvios.get(to));
    autoEnvios.delete(to);
  }

  // ===========================================================================
  //  v3.11 · Confirmación por texto y carta completa una sola vez por turno
  // ===========================================================================

  /**
   * "confirmo", "así está bien", "envíalo", "hagan el pedido"… (pedidoTexto.esConfirmacion).
   * Con el pedido pendiente se envía YA sin el formulario (Sheets, Loggro, aviso al negocio y cobro)
   * con lo que el cliente dio en el chat: entrega, dirección si es domicilio, pago y nombre (del perfil
   * de WhatsApp o escrito); el celular sale de su número. Si falta algo, se le pide aquí mismo y el
   * pedido sale apenas lo responda. Nunca pasa por la IA (antes la IA contestaba "¡Pedido confirmado!"
   * sin que el pedido llegara a la cocina).
   */
  async confirmarPorTexto(to, t) {
    const s = sesion(to);
    const p = s.pedido;
    if (!this.pedidoPendiente(to)) {
      const enviado = p?.estado === 'enviado' && Date.now() - (p.ultimoAt ?? p.enviadoAt ?? 0) < 3 * 3600 * 1000;
      await whatsappService.sendMessage(to, enviado
        ? `Tu pedido ya está en la cocina 👨‍🍳✅\n\n${s.pedidoStr}`
        : 'Aún no tengo un pedido tuyo para confirmar 🤔. Escríbeme qué quieres pedir (ej.: _2 perros clásicos y una limonada_) o envía tu carrito 🛒 😊');
      return true;
    }
    // Lo que venga en el mismo mensaje: "confirmo, pago en efectivo", "confirmo, sin cebolla".
    const anotados = datosEnTexto(t);
    if (Object.keys(anotados).length) recordar(to, anotados);
    const { observaciones } = observacionesEnTexto(t);
    if (observaciones.length) this.anotarObservaciones(to, observaciones);
    recordar(to, { obsListas: true }); // confirmar = no hay más observaciones
    this.cancelarEnvioAuto(to);
    if (!config.PEDIDO_SIN_FLOW) {
      // Sin el envío por chat: como el botón "Confirmar pedido" (se abre el formulario).
      if (p.estado === 'confirmar' && p.paso !== 'confirmar') return this.pedirConfirmacion(to);
      return p.estado === 'confirmar' ? this.confirmarPedido(to) : this.menuPedido(to);
    }
    p.estado = 'datos';
    p.porTexto = true;
    const faltan = this.faltanSinFlow(to);
    if (faltan.length) {
      const NOMBRES = { entrega: 'si es a domicilio o para recoger', direccion: 'la dirección', pago: 'cómo vas a pagar', nombre: 'tu nombre' };
      const lista = faltan.map((f) => NOMBRES[f]);
      const texto = lista.length > 1 ? `${lista.slice(0, -1).join(', ')} y ${lista.at(-1)}` : lista[0];
      await this.pedirDatoSinFlow(to, faltan[0], { intro: `¡Perfecto! 👌 Para enviar tu pedido a la cocina solo me falta saber ${texto}.\n\n` });
      this.programarRecordatorio(to);
      return true;
    }
    await this.enviarPedidoSinFlow(to);
    return true;
  }

  /** v3.11: ¿ya vio la carta completa en este turno? (la primera vez la marca como vista y responde false). */
  menuYaVisto(to) {
    const s = sesion(to);
    const turno = turnoActual() ?? 'fuera';
    if (s.menuTurno === turno) return true;
    s.menuTurno = turno;
    return false;
  }

  /**
   * v3.11: "Pedir" (botón o texto). La carta completa sale una sola vez por turno, como la bienvenida;
   * las siguientes veces no se repite (el cliente se perdía de su pedido): se le pregunta qué más quiere.
   */
  async menuPrincipal(to) {
    if (!this.menuYaVisto(to)) {
      await this.menuCarta(to);
      await this.menuCarta2(to);
      await this.botonSi(to);
      return;
    }
    return this.ofrecerMas(to);
  }

  /**
   * v3.11: "¿Qué más quieres agregar?" sin repetir la carta completa. El cliente escribe lo que quiere
   * ("una gaseosa", "unas papas") y ve solo esas opciones (carrusel o la carta de esa categoría).
   */
  async ofrecerMas(to) {
    const s = sesion(to);
    const pendiente = this.pedidoPendiente(to);
    if (pendiente) s.modoCarrito = 'agregar'; // el próximo carrito se suma
    const texto = pendiente
      ? `*Tu pedido* 🛒\n\n${s.pedidoStr}\n\n¿Qué más quieres agregar? ✍️ Escríbemelo (ej.: _una limonada_, _unas papas_) y te muestro las opciones, o envía el carrito 🛒: lo sumo a tu pedido.`
      : '¿Qué se te antoja? 😋 Escríbeme el plato o lo que buscas (ej.: _hamburguesa_, _picada_, _una limonada_) y te muestro las opciones.';
    const botones = [{ type: 'reply', reply: { id: 'si', title: 'Bebidas 🍹' } }];
    botones.push(pendiente
      ? { type: 'reply', reply: { id: 'ped_seguir', title: 'Seguir con mi pedido' } }
      : { type: 'reply', reply: { id: 'ver_carta', title: 'Ver la carta 📄' } });
    await whatsappService.sendInteractiveButtons(to, texto.slice(0, 1024), botones);
  }

  /** flow.js (pantalla DETAILS): lo que alcanzó a llenar, por si no confirma el resumen. */
  flowParcial(numero, data) {
    const p = obtenerSesion(numero)?.pedido;
    if (p && p.estado === 'datos' && data) p.flowParcial = { ...data };
  }

  /** flow.js (pantalla SUMMARY): ¿el pedido ya se envió por el chat? Entonces no se repite la comanda. */
  flowTardio(numero) {
    const p = obtenerSesion(numero)?.pedido;
    if (!p?.porChat || p.estado !== 'enviado') return false;
    p.flowTardio = true;
    return true;
  }

  /** "Me llamo Ana María", "a nombre de Roger" → "Ana María" / "Roger" (o '' si no parece un nombre). */
  nombreEnTexto(texto) {
    let t = nombreLimpio(String(texto ?? '').replace(/^(hola|buenas)[,!.\s]*/i, ''));
    t = t.replace(/^(me llamo|mi nombre es|soy|a nombre de|al nombre de|nombre|es para|para)\s+/i, '').trim();
    const n = normalizar(t);
    const palabras = n.split(/\s+/).filter(Boolean);
    if (!palabras.length || palabras.length > 5 || n.length > 40) return '';
    if (/[¿?]/.test(String(texto)) || /^(cuanto|cuanta|que|como|donde|cuando|cual|por que|porque|a que|hay|tienen|y el)\b/.test(n)) return '';
    if (/\d/.test(t) || esConfirmacion(t, { debil: true }) || sinObservaciones(t) || esCancelar(t) || esCortesia(t) || esCompra(t) || Object.keys(datosEnTexto(t)).length) return '';
    if (/^(si|no|ok|listo|gracias|hola|buenas|buenos dias|buenas tardes|buenas noches|domicilio|recoger|efectivo|transferencia|nequi|pse|cancelar|asesor|menu|carta|pedido)$/.test(n)) return '';
    return t.split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
  }

  /** Programa el próximo recordatorio (o lo cancela si ya no hace falta). */
  programarRecordatorio(to) {
    clearTimeout(temporizadores.get(to));
    temporizadores.delete(to);
    const s = obtenerSesion(to);
    if (!this.pedidoPendiente(to) || (s.pedido.recordatorios ?? 0) >= config.RECORDATORIO_PEDIDO_MAX) return;
    const t = setTimeout(() => {
      temporizadores.delete(to);
      this.recordarPedido(to, { automatico: true }).catch((error) => {
        console.error('[pedido] no se pudo enviar el recordatorio:', error.message);
        reportarFalla(error, { to, step: 'recordatorio del pedido pendiente' });
      });
    }, config.RECORDATORIO_PEDIDO_MIN * 60 * 1000);
    t.unref?.();
    temporizadores.set(to, t);
  }

  /** El cliente escribió: el recordatorio se cuenta desde ahora (no se le interrumpe mientras habla). */
  tocarSeguimiento(to) {
    if (temporizadores.has(to)) this.programarRecordatorio(to);
  }
}

export default new MessageHandler();
