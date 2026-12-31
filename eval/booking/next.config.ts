import type { NextConfig } from "next";

const config: NextConfig = {
  devIndicators: false,
  agentRules: false,
  experimental: { agentUpgrade: false },
  turbopack: { root: process.cwd() },
  serverExternalPackages: ["pg"],
};
export default config;
