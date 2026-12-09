# Flow de pedido precargado (v3.10.1) · SamuelitoBot

Con `FLOW_PRECARGA=true`, el bot abre el Flow de pedido con lo que el cliente ya dio en el chat. Solo envía los datos que conoce:

```json
"flow_action": "navigate",
"flow_action_payload": {
  "screen": "DETAILS",
  "data": { "init_values": {
    "name": "Ana", "phone": "3001234567",
    "paradonde": "domicilio", "address": "Calle 10 # 9-133",
    "pago": "Efectivo", "recomendacion": "Sin cebolla · Poca salsa"
  } }
}
```

- `paradonde` usa los ids del RadioButtonsGroup: `restaurante` o `domicilio`.
  - Si el cliente dijo que recoge, va `restaurante` y no va dirección.
  - Si dio una dirección o dijo "a domicilio", va `domicilio`. Así se muestra el campo Dirección con la dirección ya escrita.
- `pago` usa los ids del Dropdown: `Efectivo`, `PSE` o `Transferencia`.
- `recomendacion` lleva las observaciones para la cocina.

## El Flow final
Usa **`docs/FLOW-PEDIDO-PRECARGADO.json`**. Es tu Flow actual (versión 7.3, mismos campos y textos) con tres cambios:
1. En DETAILS, `"data"` declara `init_values`, de tipo object, con `name`, `phone`, `paradonde`, `address`, `pago` y `recomendacion`.
2. En el `Form` de DETAILS: `"init-values": "${data.init_values}"`.
3. El botón Continue de DETAILS también envía `"paradonde": "${form.paradonde}"`. Si el cliente elige *Recoger en restaurante*, el bot ignora la dirección aunque haya quedado escrita.

SUMMARY no cambia.

## Pasos
1. Despliega el bot v3.10.1. Con `FLOW_PRECARGA` apagado, todo sigue igual.
2. En el Flow Builder de Meta, abre el Flow de pedido (`FLOW_ID_PEDIDO`) y reemplaza el JSON por `docs/FLOW-PEDIDO-PRECARGADO.json`.
3. Guarda el Flow **sin publicarlo** y pruébalo en borrador con `docs/postman-flow-precargado.json` (`"mode": "draft"`):
   - cambia el número en `to` y en `flow_token`;
   - revisa que el Flow abra con todos los datos y con la Dirección visible;
   - cambia a *Recoger en restaurante* y confirma.
4. Publica el Flow.
5. Pon `FLOW_PRECARGA=true` en Railway.

Si Meta rechaza el mensaje con la precarga, apaga `FLOW_PRECARGA` y el Flow vuelve a abrir vacío.
