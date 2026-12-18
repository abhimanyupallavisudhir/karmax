// Folders and the working set. A folder's items come from the engine in pages (it reads Files' listing
// in pages, so a 100,000-file folder is never held whole). What changed comes from the engine's own
// order of changes, after it read tavya's activity log from its cursor: never from listing again.

import FileProvider
import Foundation
import TavyaSync

final class Enumerator: NSObject, NSFileProviderEnumerator {
    let engine: SyncEngine
    /// The folder's engine id; nil for the working set.
    let container: String?
    let queue = DispatchQueue(label: "io.tavya.finder.enumerator", qos: .userInitiated)

    init(engine: SyncEngine, container: String?) {
        self.engine = engine
        self.container = container
    }

    func invalidate() {}

    func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
        queue.async {
            // The working set starts empty: items become known as Finder opens folders, and their changes follow.
            guard let container = self.container else { observer.finishEnumerating(upTo: nil); return }
            do {
                let got = try self.engine.enumerate(container: container, page: Pages.engine(page))
                observer.didEnumerate(got.items.map(FinderItem.init))
                observer.finishEnumerating(upTo: got.nextPage.map(Pages.provider))
            } catch {
                observer.finishEnumeratingWithError(Errors.provider(error))
            }
        }
    }

    func enumerateChanges(for observer: NSFileProviderChangeObserver, from syncAnchor: NSFileProviderSyncAnchor) {
        queue.async {
            do {
                // Read tavya's log first; offline, report what is already known.
                do { _ = try self.engine.pull() } catch SyncError.Offline(_) {}
                let page = try self.engine.changesSince(anchor: Anchors.engine(syncAnchor), limit: 500)
                if !page.updated.isEmpty { observer.didUpdate(page.updated.map(FinderItem.init)) }
                if !page.deleted.isEmpty { observer.didDeleteItems(withIdentifiers: page.deleted.map(Ids.provider)) }
                observer.finishEnumeratingChanges(upTo: Anchors.provider(page.anchor), moreComing: page.more)
            } catch {
                observer.finishEnumeratingWithError(Errors.provider(error))
            }
        }
    }

    func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
        queue.async { completionHandler((try? self.engine.currentAnchor()).map(Anchors.provider)) }
    }
}
