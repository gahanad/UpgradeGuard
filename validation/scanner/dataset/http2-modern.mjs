import http2 from 'node:http2';

export function modernHttp2Client(url) {
  const client = http2.connect(url);
  const req = client.request({ ':path': '/health' });
  return req;
}
