# Flow de pedido precargado (v3.9) · SamuelitoBot

Con `FLOW_PRECARGA=true` el bot abre el Flow de pedido con lo que el cliente ya dio en el chat:

```json
"flow_action": "navigate",
"flow_action_payload": {
  "screen": "DETAILS",
  "data": { "init_values": { "name": "Ana", "phone": "3001234567", "address": "Calle 10 # 9-133", "pago": "Efectivo" } }
}
```

Solo van los datos conocidos. Desde la v3.10 también va `recomendacion` con las observaciones que el cliente
dio en el chat ("Sin cebolla · Poca salsa"); el campo ya está declarado abajo, no hay que cambiar el Flow. Las claves son los `name` de los campos del Flow de Samuelito
(`name`, `phone`, `address`, `pago`); `pago` usa los mismos ids del Dropdown (`Efectivo`, `PSE`, `Transferencia`).

## Cambios en el Flow (Flow Builder de Meta)
1. En la pantalla **DETAILS**, agrega en `"data"`:
```json
"data": {
  "init_values": {
    "type": "object",
    "properties": {
      "name": { "type": "string" }, "phone": { "type": "string" },
      "address": { "type": "string" }, "pago": { "type": "string" }, "recomendacion": { "type": "string" }
    },
    "__example__": { "name": "Ana", "phone": "3001234567", "pago": "Efectivo" }
  }
}
```
2. En el `Form` de DETAILS agrega: `"init-values": "${data.init_values}"`.
3. Revisa que los `name` de los campos sean `name`, `phone`, `address`, `pago` (si alguno se llama distinto,
   avísame y ajusto `valoresFlowPedido` en messageHandler.js).
4. Publica el Flow. Prueba con `docs/postman-flow-precargado.json` (usa `"mode": "draft"` antes de publicar).
5. Pon `FLOW_PRECARGA=true` en Railway.

Orden importante: primero despliega el bot (con `FLOW_PRECARGA` apagado no cambia nada), después publica
el Flow y al final enciende `FLOW_PRECARGA`. Si Meta rechaza el mensaje, apágalo y el Flow vuelve a abrir vacío.
