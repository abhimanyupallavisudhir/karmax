// A desktop app's sign-in window for the Windows screen test (test/screen-windows.test.cjs): a user name field, a
// password field (UseSystemPasswordChar: UI Automation's IsPassword), and Enter writing both to the file it is given.
using System;
using System.IO;
using System.Windows.Forms;

class SignIn : Form {
  [STAThread]
  static void Main(string[] args) { Application.EnableVisualStyles(); Application.Run(new SignIn(args[0])); }

  SignIn(string output) {
    Text = "Sign in to Example";
    Width = 440; Height = 220;
    StartPosition = FormStartPosition.CenterScreen;
    TopMost = true;
    var user = new TextBox { Left = 20, Top = 20, Width = 380, Name = "user" };
    var pass = new TextBox { Left = 20, Top = 60, Width = 380, Name = "pass", UseSystemPasswordChar = true };
    var ok = new Button { Text = "Sign in", Left = 20, Top = 100, Width = 120 };
    ok.Click += (s, e) => { File.WriteAllText(output, user.Text + "\n" + pass.Text); Close(); };
    Controls.AddRange(new Control[] { user, pass, ok });
    AcceptButton = ok;
    Shown += (s, e) => { Activate(); pass.Focus(); };
  }
}
