-- Run with nvim --clean --headless -l scripts/neovim-interop.lua /path/to/nvim
-- The argument is the unpacked Blood Neovim plugin, not the editor executable.
-- All other tools come from PATH. No source checkout is used at runtime.
local api, fn = vim.api, vim.fn
local function executable(name)
  local path = fn.exepath(name)
  assert(path ~= "", name .. " is missing from PATH")
  return path
end

local server = executable("blood-language-server")
local compiler = executable("blood")
local formatter = executable("bloodier")
local plugin = fn.fnamemodify(assert(arg[1], "Pass the Blood plugin directory"), ":p")
assert(fn.filereadable(plugin .. "parser/blood.so") == 1, "Install the native parser first")
vim.opt.runtimepath:prepend(plugin)
vim.cmd("filetype plugin on")
vim.cmd("runtime ftdetect/blood.lua")
vim.o.swapfile = false
vim.o.undofile = false

local root = fn.tempname() .. " Blood tools"
local edited = root .. "/main.blood"
local library = root .. "/numbers.blood"
local disk = { "namespace demo", "", 'test "adds" {assert plus(40,2)==42}' }
local client, exited
local function wait_for(message, condition)
  if not vim.wait(20000, condition, 20) then error("Timed out waiting for " .. message) end
end

local function run()
  assert(fn.mkdir(root, "p") == 1)
  assert(fn.writefile({ 'Package { name: "demo" }' }, root .. "/package.blood") == 0)
  assert(fn.writefile({
    "namespace demo",
    "/// Adds two numbers.",
    "pub fn plus(a: u64, b: u64) -> u64 { a + b }",
  }, library) == 0)
  assert(fn.writefile(disk, edited) == 0)
  local function check(...)
    local r = vim.system({ compiler, ... }, { cwd = root, text = true }):wait(30000)
    assert(r.code == 0, (r.stderr or "") .. (r.stdout or ""))
  end
  check("check", "--offline")
  vim.cmd.edit(fn.fnameescape(edited))
  local buf = api.nvim_get_current_buf()
  assert(vim.bo[buf].filetype == "blood", "native filetype detection failed")
  local parser = vim.treesitter.get_parser(buf, "blood")
  assert(not parser:parse()[1]:root():has_error(), "Tree-sitter rejected the test program")
  local col = assert(disk[3]:find("plus", 1, true)) - 1
  local function captured()
    for _, info in ipairs(vim.treesitter.get_captures_at_pos(buf, 2, col)) do
      if info.capture == "function.call" then return true end
    end
    return false
  end
  wait_for("function.call highlighting", captured)

  local id = assert(vim.lsp.start({
    name = "blood-tools-interop",
    cmd = { server, "--stdio", "--blood", compiler, "--bloodier", formatter },
    root_dir = root,
    on_exit = function(code, signal)
      exited = { code = code, signal = signal }
    end,
    flags = { debounce_text_changes = 10 },
  }))
  client = assert(vim.lsp.get_client_by_id(id))
  wait_for("server startup", function() return client.initialized end)
  assert(client.server_capabilities.textDocumentSync.change == 2, "expected incremental sync")
  local function request(method, params)
    params.textDocument = { uri = vim.uri_from_bufnr(buf) }
    local response, err = client:request_sync("textDocument/" .. method, params, 15000, buf)
    assert(response, vim.inspect(err))
    assert(not response.err, vim.inspect(response.err))
    return response.result
  end
  local here = { line = 2, character = col }
  local location = request("definition", { position = here })
  if vim.islist(location) then location = location[1] end
  -- The server may use a canonical URI for a closed file. On macOS /var
  -- and /private/var refer to the same tree. An open URI must retain its identity.
  local target = vim.uri_to_fname(location.uri or location.targetUri)
  assert(vim.uv.fs_realpath(target) == vim.uv.fs_realpath(library), vim.inspect(location))
  local refs = request("references", { position = here, context = { includeDeclaration = true } })
  assert(#refs == 2, vim.inspect(refs))
  local open_uri = vim.uri_from_bufnr(buf)
  assert(refs[1].uri == open_uri or refs[2].uri == open_uri, vim.inspect(refs))
  local hover = request("hover", { position = here })
  assert(hover and vim.inspect(hover.contents):find("plus", 1, true), vim.inspect(hover))
  local names = request("completion", { position = { line = 2, character = col + 2 } })
  local found
  for _, item in ipairs(names.items or names) do
    if item.label == "plus" then found = true end
  end
  assert(found, "missing cross-file completion for plus")
  local second = assert(disk[3]:find(",2", 1, true))
  local help = request("signatureHelp", { position = { line = 2, character = second } })
  local signature = assert(help.signatures[1], vim.inspect(help))
  assert(#signature.parameters == 2 and (signature.activeParameter or help.activeParameter) == 1,
    vim.inspect(help))
  local outline = request("documentSymbol", {})
  assert(vim.inspect(outline):find("adds", 1, true), vim.inspect(outline))
  local tokens = request("semanticTokens/full", {})
  assert(#tokens.data > 0 and #tokens.data % 5 == 0)
  -- Keep all changes in memory until the final compiler check. The compiler
  -- must see the unsaved buffer and the server must clear stale diagnostics.
  local function mismatch()
    for _, diag in ipairs(vim.diagnostic.get(buf)) do
      if diag.source == "blood" and diag.code == "type_mismatch" then return true end
    end
    return false
  end
  local value = assert(disk[3]:find("40", 1, true)) - 1
  api.nvim_buf_set_text(buf, 2, value, 2, value + 2, { "true" })
  wait_for("native type_mismatch in the unsaved overlay", mismatch)
  api.nvim_buf_set_text(buf, 2, value, 2, value + 4, { "39" })
  wait_for("diagnostic clearance", function() return #vim.diagnostic.get(buf) == 0 end)
  local function format()
    return request("formatting", { options = { tabSize = 4, insertSpaces = true } })
  end
  local edits = format()
  assert(#edits > 0, "formatter returned no edits for compact source")
  vim.lsp.util.apply_text_edits(edits, buf, client.offset_encoding)
  local lines = api.nvim_buf_get_lines(buf, 0, -1, false)
  assert(vim.tbl_contains(lines, "    assert plus(39, 2) == 42"), vim.inspect(lines))
  assert(vim.deep_equal(fn.readfile(edited), disk), "unsaved overlay changed the file")
  assert(not parser:parse()[1]:root():has_error())
  assert(#format() == 0, "formatting the formatted buffer returned more edits")
  -- Make the test true and run it with the real compiler after saving.
  vim.cmd([[silent %s/plus(39,/plus(40,/]])
  vim.cmd("silent write")
  check("test", "--offline")

  -- Apply one real workspace edit to an open caller and a closed definition.
  -- Neovim loads the second buffer itself. Verify both edits before saving.
  local call = assert(fn.searchpos("plus(", "nw"))
  assert(call[1] > 0, "missing formatted call")
  local position = { line = call[1] - 1, character = call[2] - 1 }
  local range = request("prepareRename", { position = position })
  assert(range.start.character == position.character and range["end"].character == position.character + 4,
    vim.inspect(range))
  local change = request("rename", { position = position, newName = "add_pair" })
  vim.lsp.util.apply_workspace_edit(change, client.offset_encoding)
  local definition = vim.uri_to_bufnr(location.uri or location.targetUri)
  local function lines_for(buffer)
    return table.concat(api.nvim_buf_get_lines(buffer, 0, -1, false), "\n")
  end
  assert(lines_for(buf):find("assert add_pair(40, 2) == 42", 1, true), lines_for(buf))
  assert(lines_for(definition):find("pub fn add_pair(", 1, true), lines_for(definition))
  assert(not lines_for(buf):find("plus", 1, true) and not lines_for(definition):find("plus", 1, true))
  api.nvim_buf_call(definition, function() vim.cmd("silent write") end)
  vim.cmd("silent write")
  check("test", "--offline")
end

local ok, err = xpcall(run, debug.traceback)
if client then
  client:stop()
  -- is_stopped() can become true as soon as shutdown starts. Let the
  -- server finish disposing its compiler and report its actual exit.
  if not vim.wait(5000, function() return exited ~= nil end, 20) then
    client:stop(true)
  end
end
fn.delete(root, "rf")
if not ok then error(err) end
assert(exited, "Language server did not exit after shutdown")
assert(exited.code == 0 and exited.signal == 0, vim.inspect(exited))
print("PASS: highlighting, navigation, assistance, diagnostics, formatting, rename, blood test and shutdown")
