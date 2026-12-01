/** @type {import('next').NextConfig} */
const nextConfig = {
  // Static Export (SPA) habilitado para funcionar tanto en Vercel como dentro de Capacitor (Android / iOS)
  output: 'export',
  images: {
    unoptimized: true,
  },
  webpack: (config) => {
    config.resolve.alias.canvas = false;
    return config;
  },
};

export default nextConfig;
