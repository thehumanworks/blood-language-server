-- Usage: nvim --clean --headless -l scripts/neovim-package-completion.lua SERVER PROJECT [baseline | watchless BLOOD GRANT_TEMPLATE]
-- Requires an isolated, already installed Blood 0.0.30 project with direct http.
local server = assert(arg[1]); local root = assert(arg[2]); local baseline = arg[3] == "baseline"
local file = root .. "/main.blood"; vim.cmd("edit " .. vim.fn.fnameescape(file))
local buf = vim.api.nvim_get_current_buf(); vim.bo[buf].filetype = "blood"
local id = assert(vim.lsp.start({ name="blood-repro",cmd={server,"--stdio"},root_dir=root },{bufnr=buf}))
local client = assert(vim.lsp.get_client_by_id(id))
assert(vim.wait(20000,function() return client.initialized end,10),"server did not initialize")
local function choices(expr)
  local line = "fn probe() { " .. expr
  vim.api.nvim_buf_set_lines(buf,0,-1,false,{"namespace repro",line .. " }"})
  local r = assert(client:request_sync("textDocument/completion",{
    textDocument={uri=vim.uri_from_bufnr(buf)}, position={line=1,character=#line},
    context={triggerKind=2, triggerCharacter="."}},10000,buf))
  assert(not r.err,vim.inspect(r.err)); local list = r.result and r.result.items or {}; local names={}
  for _,x in ipairs(list) do names[x.label]=true end
  return #list,names
end
local s,sn=choices("std."); local h,hn=choices("http."); local m,mn=choices("http.MethodSet.")
print(("Neovim %s, std %d, http %d (MethodSet=%s), http.MethodSet %d (empty=%s)"):format(vim.version().minor,s,h,tostring(hn.MethodSet==true),m,tostring(mn.empty==true)))
assert(s>0 and sn.Vec, "std control failed")
if baseline then assert(h==0 and m==0) else
  assert(h>0 and hn.MethodSet and mn.empty)
  local _,client_ops=choices("http.Client.op"); assert(client_ops.open,"shareable service operation missing")
  local _,exec=choices("http.Client.exec"); assert(exec.execute and exec.execute_all,"missing service + extension siblings")
  local _,clear=choices("http.ClientStubCtrl.clear_"); assert(clear.clear_routes and clear.clear_requests,"stub controls missing")
  local _,linear_type=choices("http.OpenedRes"); assert(linear_type.OpenedResponse,"linear struct missing")
  print("Neovim verified: Client.open, execute, execute_all; ClientStubCtrl.clear_routes, clear_requests; OpenedResponse")
end
if arg[3] == "watchless" then
  -- Isolated caller-owned fixture only. The real package manager removes
  -- transitive grants too, so restore the test grant template before re-adding.
  local blood,template=assert(arg[4]),assert(arg[5])
  assert(not vim.lsp.protocol.make_client_capabilities().workspace.didChangeWatchedFiles.dynamicRegistration,
    "this playback must exercise an editor without dynamic file watching")
  local function run(args)
    local r=vim.system(args,{cwd=root,text=true}):wait(30000)
    assert(r.code==0,(r.stdout or "") .. (r.stderr or ""))
  end
  run({blood,"pkg","remove","http","--offline"})
  local removed=choices("http.MethodSet.em"); assert(removed==0,"removed HTTP visible without watch notification")
  assert(vim.uv.fs_copyfile(template,root.."/package.blood"))
  run({blood,"pkg","add","http","--offline","--caps","Clock,Fs,Net,Process,Random,Scheduler"})
  local _,again=choices("http.MethodSet.em"); assert(again.empty,"newly installed HTTP not visible without watch notification")
  print("Neovim verified live remove and re-add, same client, no watcher notifications")
end
client:stop(true)
