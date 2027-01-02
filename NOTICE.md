# Third-party notices

Blood compiler and standard library code, signatures and documentation are from [Anomaly's Blood 0.0.30](https://github.com/anomalyco/blood/tree/c28f09053cb2fdabfd3bd6ee6aa8222ad3614309). The MIT notice below covers the upstream material used by this repository, including the generated declaration snapshots in `data/stdlib.json` and `data/packages.jsonl`, the grammar and compiled parser in `vendor/tree-sitter-blood`, and source examples adapted from Blood.

The grammar, scanner and Wasm in this snapshot match [Blood Syntax Highlighter revision fffb7bc](https://github.com/thehumanworks/blood-syntax-highlighter/tree/fffb7bcb71360cd004424fd151dae9897249518f). This adaptation corrects parsing differences including malformed numeric words, function contracts, Unicode comments and interpolated strings. The snapshot includes the grammar sources, locked hashes and original notice.

The npm tarball includes web-tree-sitter, vscode-languageserver-protocol, vscode-languageserver-types and vscode-jsonrpc. Each retains its MIT license under its own directory in `node_modules`. See the included third-party notices for the Microsoft packages. The MCP integration bundles `@modelcontextprotocol/server`, `@modelcontextprotocol/core`, `@opentelemetry/api` and `zod`. Each includes its own `LICENSE` file. The MCP SDK notices describe the transition from MIT to Apache-2.0. OpenTelemetry API is distributed under Apache-2.0 and Zod under MIT.

No public license has been specified for this project's original code.

MIT License

Copyright (c) 2026 Anomaly

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Tree-sitter generated parser support

The MIT License (MIT)

Copyright (c) 2018 Max Brunsfeld

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
