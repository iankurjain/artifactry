import UIKit
import UniformTypeIdentifiers

/// "Share to Artifactry" on iOS: takes a link or text from the share sheet,
/// hands it to the app through the App Group, and opens the app, where the
/// web app opens Save a link / Save HTML or text prefilled.
///
/// Files are not handled yet: the app loads https://app.artifactry.app, and
/// iOS will not let that page read a file from the App Group container. See
/// mobile/README.md, "iOS share extension".
///
/// Not in the Xcode project by default, because App Groups need a paid Apple
/// developer team. mobile/README.md has the steps to add the target.
class ShareViewController: UIViewController {
    private let appGroupId = "group.app.artifactry.mobile" // = CapacitorShareTarget.appGroupId
    private let appURL = URL(string: "artifactry://share")!

    override func viewDidLoad() {
        super.viewDidLoad()
        Task { await handleShare() }
    }

    private func handleShare() async {
        let items = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        var texts: [String] = []
        var title = ""

        for item in items {
            if title.isEmpty, let t = item.attributedContentText?.string, !t.isEmpty { title = t }
            for provider in item.attachments ?? [] {
                if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                   let url = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL,
                   !url.isFileURL {
                    texts.append(url.absoluteString)
                } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                          let text = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String {
                    texts.append(text)
                }
            }
        }

        // Safari sends the page title as the content text and the URL as an
        // attachment; avoid saving the title twice.
        if texts.contains(title) { title = "" }

        if !texts.isEmpty, let defaults = UserDefaults(suiteName: appGroupId) {
            defaults.set(["title": title, "texts": texts, "files": [[String: Any]]()], forKey: "share-target-data")
        }

        await MainActor.run {
            openApp()
            extensionContext?.completeRequest(returningItems: nil)
        }
    }

    /// Extensions cannot call UIApplication.shared; walk the responder chain to
    /// reach it. If this ever stops working, the app still picks the share up
    /// the next time it becomes active (the plugin checks on didBecomeActive).
    private func openApp() {
        var responder: UIResponder? = self
        while let current = responder {
            if let application = current as? UIApplication {
                application.open(appURL, options: [:], completionHandler: nil)
                return
            }
            responder = current.next
        }
    }
}
