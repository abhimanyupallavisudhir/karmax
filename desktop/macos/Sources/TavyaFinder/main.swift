// The extension's entry point: hand the process to the extension runtime, which makes
// TavyaFinderExtension (FinderCore) for each domain the app added.
import Foundation
import FinderCore

@_silgen_name("NSExtensionMain")
func NSExtensionMain(_ argc: Int32, _ argv: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>) -> Int32

FinderExtension.linkIn()
exit(NSExtensionMain(CommandLine.argc, CommandLine.unsafeArgv))
