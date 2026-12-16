// Sync App do userscript "Go! Sipal - Cronograma no MS Project".
// Fica na bandeja, escuta só em localhost:8765 e controla o MS Project por COM.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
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
            public dynamic App;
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
            Version v;
            if (!Version.TryParse(Application.ProductVersion, out v)) return Protocol;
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
        static dynamic GetApp()
        {
            Type t = Type.GetTypeFromProgID("MSProject.Application");
            if (t == null) throw new Exception("MS Project não está instalado.");
            dynamic app = null;
            // prefere o Project já aberto; só cria uma instância nova se não houver
            try { app = System.Runtime.InteropServices.Marshal.GetActiveObject("MSProject.Application"); } catch { }
            if (app == null)
            {
                try { app = Activator.CreateInstance(t); }
                catch (Exception ex) { throw new Exception("criar instância COM: " + Describe(ex)); }
            }
            try { app.Visible = true; } catch { } // algumas versões não aceitam; a janela já abre sozinha
            return app;
        }

        static void SaveAs(dynamic app, string path, string format)
        {
            object m = Type.Missing;
            app.FileSaveAs(path, m, m, m, m, m, m, m, m, format);
        }

        static string Describe(Exception ex)
        {
            Exception b = ex;
            while (b.InnerException != null) b = b.InnerException;
            return b.GetType().Name + " 0x" + b.HResult.ToString("X8") + " " + b.Message;
        }

        static string OpenSession(string xml)
        {
            string id = Guid.NewGuid().ToString("N");
            string dir = Path.Combine(Root, id);
            Directory.CreateDirectory(dir);
            string input = Path.Combine(dir, "entrada.xml");
            string mpp = Path.Combine(dir, "cronograma-" + id.Substring(0, 6) + ".mpp");
            File.WriteAllText(input, xml, new UTF8Encoding(false));
            dynamic app;
            try { app = GetApp(); }
            catch (Exception ex) { throw new Exception("iniciar o Project: " + Describe(ex)); }
            var errs = new System.Collections.Generic.List<string>();
            bool opened = false;
            try { app.FileOpenEx(Name: input, FormatID: "MSProject.XML"); opened = true; }
            catch (Exception ex) { errs.Add("FileOpenEx(XML): " + Describe(ex)); }
            if (!opened)
            {
                try { app.FileOpenEx(input); opened = true; }
                catch (Exception ex) { errs.Add("FileOpenEx: " + Describe(ex)); }
            }
            if (!opened)
            {
                try { app.FileOpen(input); opened = true; }
                catch (Exception ex) { errs.Add("FileOpen: " + Describe(ex)); }
            }
            if (!opened)
            {
                // IDispatch direto, sem o binder dinâmico
                try
                {
                    ((object)app).GetType().InvokeMember("FileOpenEx",
                        System.Reflection.BindingFlags.InvokeMethod, null, (object)app,
                        new object[] { input, "MSProject.XML" }, null, null, new[] { "Name", "FormatID" });
                    opened = true;
                }
                catch (Exception ex) { errs.Add("IDispatch: " + Describe(ex)); }
            }
            if (!opened)
            {
                string probe;
                try { probe = "Project " + (string)app.Version + " build " + (string)app.Build + ", Projects=" + (int)app.Projects.Count; }
                catch (Exception ex) { probe = "sonda: " + Describe(ex); }
                errs.Add(probe);
            }
            if (!opened) throw new Exception("abrir o XML no Project falhou. " + string.Join(" | ", errs));
            try { SaveAs(app, mpp, "MSProject.MPP"); }
            catch (Exception ex) { throw new Exception("salvar o .mpp: " + Describe(ex)); }
            Sessions[id] = new Session { Dir = dir, Mpp = mpp, App = app, Stamp = File.GetLastWriteTimeUtc(mpp) };
            return id;
        }

        static bool IsOpen(Session s)
        {
            if (Process.GetProcessesByName("WINPROJ").Length == 0) return false;
            try
            {
                int n = s.App.Projects.Count;
                for (int i = 1; i <= n; i++)
                    if (string.Equals((string)s.App.Projects.Item(i).FullName, s.Mpp, StringComparison.OrdinalIgnoreCase)) return true;
                return false;
            }
            catch { return true; } // Project ocupado (célula em edição ou caixa de diálogo)
        }

        static void Update(Session s)
        {
            if (s.State != "aberto" || IsOpen(s)) return;
            s.Changed = File.GetLastWriteTimeUtc(s.Mpp) != s.Stamp;
            if (s.Changed)
            {
                try
                {
                    dynamic app = GetApp();
                    object alerts = app.DisplayAlerts;
                    app.DisplayAlerts = false;
                    try
                    {
                        app.FileOpenEx(s.Mpp, true);
                        SaveAs(app, Path.Combine(s.Dir, "saida.xml"), "MSProject.XML");
                        app.FileCloseEx(0);
                    }
                    finally { app.DisplayAlerts = alerts; }
                    if (app.Projects.Count == 0) app.Quit(0);
                }
                catch (Exception ex)
                {
                    s.State = "erro";
                    s.Message = "Falha ao converter: " + ex.Message + ". Arquivo: " + s.Mpp;
                    return;
                }
            }
            s.State = "fechado";
        }
    }
}
