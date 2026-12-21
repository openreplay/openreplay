set -e
yarn build
npx @anthropic-ai/mcpb pack
mv mcp_app.mcpb openreplay-mcp-desktop.mcpb
