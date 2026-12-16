// Sync App do userscript "Go! Sipal - Cronograma no MS Project".
// Fica na bandeja, escuta só em localhost:8765 e controla o MS Project por COM.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace GoSipalSync
{
    static class Program
    {
        // Versão do protocolo falada com o userscript (ele exige igualdade); independe da versão do assembly.
        public const string Protocol = "1.1.0";
        const int Port = 8765;
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string RunName = "GoSipalSync";
        const string ProtoName = "gosipal-msp";
        static readonly TimeSpan IdleLimit = TimeSpan.FromMinutes(10);
        static readonly TimeSpan KeepResult = TimeSpan.FromHours(12);
        static readonly object Gate = new object();
        static long lastActivityTicks = DateTime.UtcNow.Ticks;

        static readonly string Root = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GoSipalMSProject");
        static readonly Dictionary<string, Session> Sessions = new Dictionary<string, Session>();
        static HttpListener listener;
        static NotifyIcon tray;

        class Session
        {
            public string Dir, Mpp, State = "aberto", Message = "";
            public object App;
            public DateTime Stamp;
            public DateTime Created = DateTime.UtcNow;
            public bool Changed, Delivered;
        }

        [STAThread]
        static void Main()
        {
            bool first;
            using (var mutex = new Mutex(true, "GoSipalMSProjectSync", out first))
            {
                if (!first) return;
                Directory.CreateDirectory(Root);
                Cleanup();
                RemoveAutostart();
                RegisterProtocol();

                var th = new Thread(Serve) { IsBackground = true, Name = "http" };
                th.SetApartmentState(ApartmentState.STA); // COM do Project
                th.Start();

                var wd = new Thread(Watchdog) { IsBackground = true, Name = "vigia" };
                wd.SetApartmentState(ApartmentState.STA); // conversão usa COM do Project
                wd.Start();

                var menu = new ContextMenuStrip();
                menu.Items.Add("Abrir pasta das sessões", null, (s, e) => Process.Start("explorer.exe", Root));
                menu.Items.Add("Sair", null, (s, e) => ExitApp());
                tray = new NotifyIcon
                {
                    Icon = SystemIcons.Application,
                    Text = "Go! Sipal - Sync App (" + AppVersion() + ")",
                    ContextMenuStrip = menu,
                    Visible = true
                };
                Application.Run();
                tray.Visible = false;
            }
        }

        static string AppVersion()
        {
            // ProductVersion vem com "+<hash do commit>" (SourceLink) e não passa no Version.TryParse
            Version v = Assembly.GetExecutingAssembly().GetName().Version;
            return v.Major + "." + v.Minor + "." + v.Build;
        }

        // ---------- inicialização com o Windows ----------
        static string LaunchTarget()
        {
            // ClickOnce: o exe muda de pasta a cada versão; o atalho .appref-ms é estável.
            string apps = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            string appref = Path.Combine(apps, "Sipal", "Go! Sipal - Sync App.appref-ms");
            if (File.Exists(appref)) return "\"" + appref + "\"";
            string[] found = Directory.Exists(apps) ? Directory.GetFiles(apps, "*.appref-ms", SearchOption.AllDirectories) : new string[0];
            foreach (var f in found)
                if (Path.GetFileName(f).IndexOf("Sync App", StringComparison.OrdinalIgnoreCase) >= 0) return "\"" + f + "\"";
            return "\"" + Application.ExecutablePath + "\"";
        }
        // O app não inicia mais com o Windows: o navegador o chama pelo protocolo gosipal-msp://
        // e ele se encerra sozinho quando fica ocioso.
        static void RemoveAutostart()
        {
            try { using (var k = Registry.CurrentUser.OpenSubKey(RunKey, true)) if (k != null) k.DeleteValue(RunName, false); }
            catch { }
        }

        static void RegisterProtocol()
        {
            try
            {
                string target = LaunchTarget();
                string cmd = target.EndsWith(".appref-ms\"", StringComparison.OrdinalIgnoreCase) ? "explorer.exe " + target : target;
                using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + ProtoName))
                {
                    k.SetValue("", "URL:Go! Sipal Sync App");
                    k.SetValue("URL Protocol", "");
                    using (var c = k.CreateSubKey(@"shell\open\command")) c.SetValue("", cmd);
                }
            }
            catch { }
        }

        static void ExitApp()
        {
            try { tray.Visible = false; } catch { }
            StopListener();
            Application.Exit();
        }

        static bool Finished(Session s)
        {
            if (DateTime.UtcNow - s.Created > KeepResult) return true;
            if (s.State == "erro") return true;
            return s.State == "fechado" && (!s.Changed || s.Delivered);
        }

        // A cada 30 s: converte sessões cujo Project já foi fechado (mesmo com a página fechada)
        // e encerra o app se estiver ocioso e sem resultados pendentes de entrega.
        static void Watchdog()
        {
            while (true)
            {
                Thread.Sleep(30000);
                try
                {
                    lock (Gate)
                    {
                        if (Process.GetProcessesByName("WINPROJ").Length == 0)
                            foreach (var s in new List<Session>(Sessions.Values)) Update(s);
                        var idle = DateTime.UtcNow - new DateTime(Interlocked.Read(ref lastActivityTicks), DateTimeKind.Utc);
                        bool pending = false;
                        foreach (var s in Sessions.Values) if (!Finished(s)) { pending = true; break; }
                        if (idle > IdleLimit && !pending) { ExitApp(); return; }
                    }
                }
                catch { }
            }
        }

        static void Cleanup()
        {
            try
            {
                foreach (var d in new DirectoryInfo(Root).GetDirectories())
                    if (d.LastWriteTime < DateTime.Now.AddDays(-15)) try { d.Delete(true); } catch { }
            }
            catch { }
        }

        // ---------- servidor HTTP ----------
        static void StopListener() { try { listener.Stop(); } catch { } }

        static void Serve()
        {
            listener = new HttpListener();
            listener.Prefixes.Add("http://localhost:" + Port + "/");
            try { listener.Start(); }
            catch (Exception ex)
            {
                MessageBox.Show("Não foi possível escutar em localhost:" + Port + ".\n" + ex.Message, "Go! Sipal - Sync App");
                Application.Exit();
                return;
            }
            while (listener.IsListening)
            {
                HttpListenerContext ctx;
                try { ctx = listener.GetContext(); } catch { break; }
                try { Handle(ctx); }
                catch (Exception ex) { try { Send(ctx, 500, "App de apoio: " + ex.Message); } catch { } }
            }
        }

        static void Handle(HttpListenerContext ctx)
        {
            Interlocked.Exchange(ref lastActivityTicks, DateTime.UtcNow.Ticks);
            var req = ctx.Request;
            string origin = req.Headers["Origin"];
            // Páginas web não enviam este cabeçalho sem CORS, que não é liberado aqui.
            if (req.Headers["X-GoSipal-MSP"] != "1" ||
                (!string.IsNullOrEmpty(origin) && origin != "https://go.sipal.com.br" && origin.IndexOf("-extension://", StringComparison.Ordinal) < 0))
            { Send(ctx, 403, "negado"); return; }

            string path = req.Url.AbsolutePath;
            string sid = req.QueryString["id"];
            Session s = null;
            if (!string.IsNullOrEmpty(sid)) Sessions.TryGetValue(sid, out s);

            if (path == "/ping") Send(ctx, 200, Protocol);
            else if (path == "/quit" && req.HttpMethod == "POST")
            {
                Send(ctx, 200, "ok");
                ExitApp();
            }
            else if (path == "/open" && req.HttpMethod == "POST")
            {
                string xml;
                using (var r = new StreamReader(req.InputStream, Encoding.UTF8)) xml = r.ReadToEnd();
                { string newId; lock (Gate) newId = OpenSession(xml); Send(ctx, 200, "{\"id\":\"" + newId + "\"}"); }
            }
            else if (path == "/status" && s != null)
            {
                lock (Gate) Update(s);
                Send(ctx, 200, "{\"state\":\"" + s.State + "\",\"changed\":" + (s.Changed ? "true" : "false") +
                    ",\"message\":\"" + Esc(s.Message) + "\"}");
            }
            else if (path == "/result" && s != null)
            {
                Send(ctx, 200, File.ReadAllText(Path.Combine(s.Dir, "saida.xml"), Encoding.UTF8));
                s.Delivered = true;
            }
            else Send(ctx, 404, "não encontrado");
        }

        static string Esc(string t)
        {
            var b = new StringBuilder();
            foreach (char c in t ?? "")
            {
                if (c == '"' || c == '\\') b.Append('\\').Append(c);
                else if (c < 32) b.Append("\\u").Append(((int)c).ToString("x4"));
                else b.Append(c);
            }
            return b.ToString();
        }

        static void Send(HttpListenerContext ctx, int code, string text)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(text);
            ctx.Response.StatusCode = code;
            ctx.Response.ContentType = "text/plain; charset=utf-8";
            ctx.Response.ContentLength64 = bytes.Length;
            ctx.Response.OutputStream.Write(bytes, 0, bytes.Length);
            ctx.Response.Close();
        }

        // ---------- MS Project (COM) ----------
        // O binder "dynamic" do C# recebe E_NOTIMPL (0x80004001) do Project em qualquer chamada.
        // Por isso tudo passa por IDispatch direto (InvokeMember), que funciona.
        const BindingFlags GetF = BindingFlags.GetProperty, SetF = BindingFlags.SetProperty,
            CallF = BindingFlags.InvokeMethod | BindingFlags.GetProperty;

        static object Get(object o, string name, params object[] args)
        { return o.GetType().InvokeMember(name, GetF, null, o, args); }

        static void Set(object o, string name, object value)
        { o.GetType().InvokeMember(name, SetF, null, o, new[] { value }); }

        static object Call(object o, string name, params object[] args)
        { return o.GetType().InvokeMember(name, CallF, null, o, args); }

        // Argumentos nomeados: names[i] corresponde a args[i].
        static object CallNamed(object o, string name, object[] args, string[] names)
        { return o.GetType().InvokeMember(name, BindingFlags.InvokeMethod, null, o, args, null, null, names); }

        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [System.Runtime.InteropServices.DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
        const int SW_MAXIMIZE = 3;

        // Maximiza o Project (o que também o traz de volta se a janela ficou fora da tela, por exemplo
        // num monitor desconectado) e o põe em primeiro plano.
        static void ShowProject(object app)
        {
            bool maximized = false;
            try { Call(app, "AppMaximize"); maximized = true; } catch { }
            foreach (var p in Process.GetProcessesByName("WINPROJ"))
            {
                IntPtr h = p.MainWindowHandle;
                if (h == IntPtr.Zero) continue;
                if (!maximized) ShowWindow(h, SW_MAXIMIZE);
                if (!SetForegroundWindow(h) || GetForegroundWindow() != h)
                {
                    // o Windows só deixa trocar o primeiro plano depois de uma entrada de teclado: um ALT solto basta
                    keybd_event(0x12, 0, 0, UIntPtr.Zero);
                    keybd_event(0x12, 0, 2, UIntPtr.Zero);
                    SetForegroundWindow(h);
                }
            }
        }

        static object ActiveApp()
        {
            try { return System.Runtime.InteropServices.Marshal.GetActiveObject("MSProject.Application"); }
            catch { return null; }
        }

        static object GetApp()
        {
            Type t = Type.GetTypeFromProgID("MSProject.Application");
            if (t == null) throw new Exception("MS Project não está instalado.");
            // prefere o Project já aberto, mas só se ele responder (a entrada na ROT pode ser de um processo morto)
            object app = ActiveApp();
            if (app != null && !WaitReady(app, TimeSpan.FromSeconds(3))) app = null;
            if (app == null)
            {
                try { app = Activator.CreateInstance(t); }
                catch (Exception ex) { throw new Exception("criar instância COM: " + Describe(ex)); }
                string err;
                if (!WaitReady(app, TimeSpan.FromSeconds(60), out err)) throw new Exception("o Project não respondeu após iniciar: " + err);
            }
            try { Set(app, "Visible", true); } catch { } // algumas versões não aceitam; a janela já abre sozinha
            return app;
        }

        // Lê propriedades simples até o Project responder (ele rejeita chamadas enquanto inicia).
        static bool WaitReady(object app, TimeSpan limit)
        {
            string err;
            return WaitReady(app, limit, out err);
        }

        static bool WaitReady(object app, TimeSpan limit, out string err)
        {
            var until = DateTime.UtcNow + limit;
            while (true)
            {
                try { Get(app, "Version"); ProjectCount(app); err = null; return true; }
                catch (Exception ex)
                {
                    err = Describe(ex);
                    if (IsDead(ex) || DateTime.UtcNow > until) return false;
                    Thread.Sleep(500);
                }
            }
        }

        static int ProjectCount(object app)
        { return Convert.ToInt32(Get(Get(app, "Projects"), "Count")); }

        // RPC_S_SERVER_UNAVAILABLE, RPC_E_DISCONNECTED, RPC_S_CALL_FAILED: o processo do Project sumiu.
        static bool IsDead(Exception ex)
        {
            Exception b = ex;
            while (b.InnerException != null) b = b.InnerException;
            uint hr = (uint)b.HResult;
            return hr == 0x800706BA || hr == 0x80010108 || hr == 0x800706BE;
        }

        static void SaveAs(object app, string path, string format)
        {
            CallNamed(app, "FileSaveAs", new object[] { path, format }, new[] { "Name", "FormatID" });
        }

        static string Describe(Exception ex)
        {
            Exception b = ex;
            while (b.InnerException != null) b = b.InnerException;
            return b.GetType().Name + " 0x" + b.HResult.ToString("X8") + " " + b.Message;
        }

        // Desliga os alertas durante a ação: sem isso o Project abre o "Assistente para importação"
        // ao abrir XML e a chamada COM fica presa esperando o usuário.
        static void Silent(object app, Action action)
        {
            object alerts = true;
            try { alerts = Get(app, "DisplayAlerts"); } catch { }
            try { Set(app, "DisplayAlerts", false); } catch { }
            try { action(); }
            finally { try { Set(app, "DisplayAlerts", alerts); } catch { } }
        }

        static string OpenSession(string xml)
        {
            string id = Guid.NewGuid().ToString("N");
            string dir = Path.Combine(Root, id);
            Directory.CreateDirectory(dir);
            string input = Path.Combine(dir, "entrada.xml");
            string mpp = Path.Combine(dir, "cronograma-" + id.Substring(0, 6) + ".mpp");
            File.WriteAllText(input, xml, new UTF8Encoding(false));
            object app;
            try { app = GetApp(); }
            catch (Exception ex) { throw new Exception("iniciar o Project: " + Describe(ex)); }
            Silent(app, () =>
            {
                // Merge=0 (pjDoNotMerge): "como um novo projeto"
                try { CallNamed(app, "FileOpenEx", new object[] { input, false, 0, "MSProject.XML" }, new[] { "Name", "ReadOnly", "Merge", "FormatID" }); }
                catch (Exception ex) { throw new Exception("abrir o XML no Project: " + Describe(ex)); }
                try { SaveAs(app, mpp, "MSProject.MPP"); }
                catch (Exception ex) { throw new Exception("salvar o .mpp: " + Describe(ex)); }
            });
            try { ShowProject(app); } catch { } // só visual: não pode derrubar a sessão
            Sessions[id] = new Session { Dir = dir, Mpp = mpp, App = app, Stamp = File.GetLastWriteTimeUtc(mpp) };
            return id;
        }

        static bool IsOpen(Session s)
        {
            if (Process.GetProcessesByName("WINPROJ").Length == 0) return false;
            for (int attempt = 0; ; attempt++)
            {
                try
                {
                    object projects = Get(s.App, "Projects");
                    int n = Convert.ToInt32(Get(projects, "Count"));
                    for (int i = 1; i <= n; i++)
                        if (string.Equals((string)Get(Call(projects, "Item", i), "FullName"), s.Mpp, StringComparison.OrdinalIgnoreCase)) return true;
                    return false;
                }
                catch (Exception ex)
                {
                    if (!IsDead(ex)) return true; // Project ocupado (célula em edição ou caixa de diálogo)
                    if (attempt > 0) return false;
                    // a instância guardada morreu, mas há outro WINPROJ: consulta o que estiver ativo (sem criar um novo)
                    object active = ActiveApp();
                    if (active == null || !WaitReady(active, TimeSpan.FromSeconds(3))) return false;
                    s.App = active;
                }
            }
        }

        static void Update(Session s)
        {
            if (s.State != "aberto" || IsOpen(s)) return;
            s.Changed = File.GetLastWriteTimeUtc(s.Mpp) != s.Stamp;
            if (s.Changed)
            {
                try
                {
                    object app = GetApp();
                    Silent(app, () =>
                    {
                        CallNamed(app, "FileOpenEx", new object[] { s.Mpp, true }, new[] { "Name", "ReadOnly" });
                        SaveAs(app, Path.Combine(s.Dir, "saida.xml"), "MSProject.XML");
                        Call(app, "FileCloseEx", 0);
                    });
                    if (ProjectCount(app) == 0) Call(app, "Quit", 0);
                }
                catch (Exception ex)
                {
                    s.State = "erro";
                    s.Message = "Falha ao converter: " + Describe(ex) + ". Arquivo: " + s.Mpp;
                    return;
                }
            }
            s.State = "fechado";
        }
    }
}
