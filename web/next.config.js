import path from 'path';

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  outputFileTracingRoot: path.join(process.cwd(), '..'),
  logging: { incomingRequests: { ignore: [/\/api\/settings\/ai\/chatgpt\/callback\b/] } },
  async headers() {
    return [
      { source: '/settings/ai', headers: [{ key: 'X-Frame-Options', value: 'DENY' }] },
      { source: '/projects/:id/stages/:n', headers: [{ key: 'X-Frame-Options', value: 'DENY' }] },
    ];
  },
};

export default nextConfig;
