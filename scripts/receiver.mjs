import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';

createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req.setEncoding('utf8')) body += chunk;
  const signature = createHmac('sha256', process.env.WEBHOOK_SECRET).update(body).digest('hex');
  const valid = req.url === '/events' && req.headers['x-signature'] === signature;
  if (valid) console.log(body);
  res.writeHead(valid ? 204 : 403).end();
}).listen(3001);
