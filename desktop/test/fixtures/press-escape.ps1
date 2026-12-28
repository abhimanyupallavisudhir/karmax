# The person presses Esc, for test/screen-windows.test.cjs: a key event no tavya-screen sent (its extra info is not
# tavya's mark), as a keyboard's would be.
Add-Type -Namespace Tavya -Name Keys -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);'
[Tavya.Keys]::keybd_event(0x1B, 0x01, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 50
[Tavya.Keys]::keybd_event(0x1B, 0x01, 2, [UIntPtr]::Zero)
