# Copias locales de dependencias

## xlsx-0.20.3.tgz (SheetJS)

SheetJS ya no publica en npm: allí la última versión es la 0.18.5, que tiene dos avisos de seguridad
(CVE-2023-30533 y CVE-2024-22363). Las versiones corregidas solo salen de su sitio oficial, y su
documentación recomienda guardar una copia en el proyecto para no depender de ese sitio al instalar:
https://docs.sheetjs.com/docs/getting-started/installation/nodejs

- Origen: https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz (descargado el 22-dic-2026, sin modificar)
- `npm outdated` y `npm audit fix` no la actualizan: hay que revisar ese sitio de vez en cuando.

Para actualizarla, descargar el `.tgz` nuevo en esta carpeta, borrar el anterior y ejecutar:

    npm rm --save xlsx
    npm i --save file:vendor/xlsx-X.Y.Z.tgz
