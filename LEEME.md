# Escáner de Libros

PWA para fotografiar páginas de libros y dejarlas planas, parejas y listas para OCR.
Sin dependencias externas: todo el procesamiento corre en el navegador.

## Publicar en GitHub Pages

1. Creá un repositorio nuevo y subí estos archivos a la raíz:

   ```
   index.html  styles.css  app.js  imaging.js
   pdfwriter.js  zipwriter.js  sw.js
   manifest.webmanifest  icon.svg  icon-180.png  icon-512.png
   ```

2. En el repo: **Settings → Pages → Source: Deploy from a branch**, rama `main`, carpeta `/ (root)`.
3. Abrí la URL en el celular y, en el menú del navegador, elegí **Agregar a pantalla de inicio**.

La cámara **solo funciona en HTTPS** (GitHub Pages ya lo es) o en `localhost`.

## Cómo escanear

La app detecta la página en vivo y **dispara sola** cuando está encuadrada y el
celular quieto. No hace falta confirmar cada foto: tras cada captura vuelve
enseguida a la cámara y aparece una miniatura como acuse. Podés apagar el
disparo automático y usar el botón, o importar fotos ya tomadas.

Dos modos de captura:

- **1 página**: una hoja por foto.
- **Libro abierto**: fotografiás las dos páginas juntas y la app las separa en
  dos. Rinde el doble, pero cada página se queda con la mitad del ancho del
  sensor; mirá el indicador de ppp antes de largarte con un capítulo entero.

Consejos que sí cambian el resultado:

- Aplaná la hoja; si hace falta, sostenela con un dedo **fuera** del bloque de texto.
- Celular **paralelo** a la página: el indicador de nivel se pone verde cuando estás derecho.
- Luz pareja. Evitá que tu sombra o la del celular caiga sobre la hoja.
- Que la página llene el recuadro, sin quedar al ras del borde.

## Control de calidad

Arriba a la derecha se ve la resolución de captura y los **ppp estimados**. El
OCR quiere 300 ppp o más; por debajo de 240 el indicador se pone ámbar.

Al guardar, cada página se revisa por dos fallas distintas, que se miden por
separado porque no son lo mismo:

- **Resolución**: se mide con el ancho en píxeles de la página ya enderezada.
- **Desenfoque**: varianza del laplaciano, calculada siempre a un ancho de
  referencia fijo. Sin ese paso la medida sube al bajar la resolución y una
  foto chica parecería más nítida que una grande.

Las páginas flojas quedan marcadas en la lista y la app avisa antes de exportar.

## Qué hace con cada foto

0. En **modo libro**, primero busca el lomo y parte la doble página en dos.
   Lo detecta por **ausencia de tinta**, no por la sombra del pliegue: entre
   los dos bloques de texto hay una franja vertical sin letras, y esa señal
   aguanta cualquier iluminación, mientras que la sombra desaparece si la luz
   es pareja.
1. **Detecta las esquinas** de la página (componente clara más grande sobre el fondo).
   Se pueden corregir a mano arrastrando los puntos; la lupa ayuda a afinar.
2. **Corrige la perspectiva** con una homografía, devolviendo la página a un rectángulo.
3. **Endereza** lo que quede torcido, buscando el ángulo que mejor separa los renglones.
4. **Normaliza la iluminación** dividiendo por el fondo local: se van sombras y viñeteo.
5. **Binariza con Sauvola** (umbral local por media y desviación), que aguanta luz despareja
   mucho mejor que un umbral global.
6. **Recorta** los márgenes en blanco sobrantes.

Medido sobre una foto simulada con perspectiva y luz despareja, la cadena devuelve el
texto a la misma calidad de OCR que un escaneo plano del mismo original.

## Modos

| Modo | Para qué sirve |
|---|---|
| **Blanco y negro** | Texto. Es el que conviene para OCR y el que menos pesa. |
| **Gris** | Páginas con fotos o grises suaves, sin binarizar. |
| **Foto** | Solo perspectiva y enderezado: láminas, mapas, ilustraciones. |

El control **Contraste del texto** mueve la `k` de Sauvola. Si las letras salen partidas,
bajalo; si queda mucha mugre de fondo, subilo.

## Exportar

- **PDF**: multipágina, 300 ppp, comprimido sin pérdida (Flate). Es el que conviene
  mandar a OCR.
- **PNG (.zip)**: una imagen por página, numeradas.

Las páginas quedan guardadas en IndexedDB, así que sobreviven si cerrás la app.

## Archivos

| Archivo | Qué contiene |
|---|---|
| `imaging.js` | Núcleo de procesamiento. Funciones puras, sin DOM: se puede probar en Node. |
| `pdfwriter.js` | Generador de PDF multipágina. |
| `zipwriter.js` | Generador de ZIP (método *store*). |
| `app.js` | Interfaz, cámara, almacenamiento y exportación. |
| `sw.js` | Service worker: deja usar la app sin conexión. |
