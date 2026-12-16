// Proxies cuya palabra se acepta al leer X-Forwarded-For (ajuste "trust proxy" de Express).
//
// Camino de una petición:
//   navegador → [Vercel, que reenvía /api] → Cloudflare → balanceador de Render → esta app
//
// Cada proxy agrega al final de X-Forwarded-For la IP de quien se le conectó. Express recorre
// la lista de derecha a izquierda y toma como req.ip la primera que NO sea de un proxy de
// confianza; lo que el cliente haya escrito queda más a la izquierda y no se usa.
//
// Se confía por rangos de IP y no por número de saltos porque Render no documenta cuántos hay:
// un número corto junta a todos en la IP de un proxy, y uno largo acepta una IP inventada.
//
// Vercel no está en la lista a propósito: no tiene rangos fijos publicados, y contar un salto
// más dejaría inventar la IP a quien llame directo a onrender.com. Las peticiones que llegan por
// Vercel quedan entonces con la IP de salida de Vercel, compartida entre usuarios. Por eso el
// cupo de quien tiene sesión se cuenta por usuario y no por IP.

// Publicados en https://www.cloudflare.com/ips (consultados el 16-dic-2026). Si Cloudflare agrega
// un rango y falta aquí, req.ip será la de Cloudflare: cupo compartido, pero nunca falsificable.
const CLOUDFLARE = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32'
];

// loopback, linklocal y uniquelocal son las redes privadas: el balanceador interno de Render.
export const PROXIES_DE_CONFIANZA = ['loopback', 'linklocal', 'uniquelocal', ...CLOUDFLARE];
