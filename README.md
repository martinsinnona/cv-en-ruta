# CV en Ruta

App web (PWA) para recorrer Capital Federal entregando CV: a pie y con una Ecobici, con GPS, rutas reales y progreso guardado en el teléfono.

- Mapa: Leaflet 1.9.4 + teselas de OpenStreetMap.
- Rutas: Valhalla (servidor público de FOSSGIS), perfiles `pedestrian` y `bicycle`; si falla, OSRM de FOSSGIS (perfiles a pie y bici). Si fallan ambos, la app lo avisa y no dibuja líneas rectas.
- Ecobici: feed GBFS oficial (`buenosaires.publicbikesystem.net/customer/gbfs/v2`), sin claves, consultado cada 60 s en la etapa de bici.
- Sin servidor propio, sin claves, sin cuentas. El progreso vive en `localStorage`.

`data.js` tiene el recorrido: 18 empresas en 16 direcciones (direcciones de la lista original, ubicadas con Nominatim/OSM), orden calculado con la matriz de caminata de Valhalla (Held-Karp, inicio en Pasteur – AMIA y fin en Florida, línea B). Usa dos Ecobicis: 057 Belgrano → 196 Hospital Argerich (de Monserrat a San Telmo) y 137 Azopardo y Chile → 132 Corrientes (de San Telmo al Microcentro). Con el orden Brasil 55 → Alicia Moreau de Justo 1780 → Paseo Colón 746, la jornada dura lo mismo que con una sola bici y se camina unos 800 m menos. En los demás tramos caminar es más rápido que ir a una estación, retirar y devolver una bici.

Servir localmente: `python3 -m http.server 8765` y abrir http://localhost:8765.
