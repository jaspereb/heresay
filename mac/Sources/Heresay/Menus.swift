// The menu bar (ARCHITECTURE §4, "Menus"; SPEC §4.7 keys). Items that belong to the web UI send it a `menu` event
// with one of `MenuCommand`'s names; the rest (open, close, folders, Use New Version…) are handled here.
//
// A key the page handles itself (keydown with preventDefault) never reaches these menus; a key the page leaves alone
// does, and arrives as a `menu` event. Mouse choices from the menu always arrive as `menu` events.
import AppKit

/// The `menu` event's `command` values.
enum MenuCommand: String, CaseIterable {
    case send, makeVersion, wholeDocumentNote, connect
    case zoomIn, zoomOut, zoomReset, toggleSidebar
    case undo, redo, copyChangeList
}

@MainActor
enum MainMenu {
    static func make() -> NSMenu {
        let main = NSMenu()
        for (title, menu) in [("Heresay", appMenu()), ("File", fileMenu()), ("Edit", editMenu()), ("View", viewMenu()),
                              ("Review", reviewMenu()), ("Window", windowMenu()), ("Help", helpMenu())] {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            menu.title = title
            item.submenu = menu
            main.addItem(item)
        }
        return main
    }

    private static func item(_ title: String, _ action: Selector?, _ key: String = "",
                             _ mods: NSEvent.ModifierFlags = .command, target: AnyObject? = nil) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
        i.keyEquivalentModifierMask = key.isEmpty ? [] : mods
        i.target = target
        return i
    }

    /// A menu item that sends `command` to the key window's UI.
    private static func ui(_ title: String, _ command: MenuCommand, _ key: String = "",
                           _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
        let i = item(title, #selector(WebWindowController.sendMenuCommand(_:)), key, mods)
        i.representedObject = command.rawValue
        return i
    }

    private static func appMenu() -> NSMenu {
        let m = NSMenu()
        m.addItem(item("About Heresay", #selector(AppDelegate.showAbout(_:))))
        m.addItem(.separator())
        let services = NSMenuItem(title: "Services", action: nil, keyEquivalent: "")
        services.submenu = NSMenu(title: "Services")
        m.addItem(services)
        m.addItem(.separator())
        m.addItem(item("Hide Heresay", #selector(NSApplication.hide(_:)), "h"))
        m.addItem(item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]))
        m.addItem(item("Show All", #selector(NSApplication.unhideAllApplications(_:))))
        m.addItem(.separator())
        m.addItem(item("Quit Heresay", #selector(NSApplication.terminate(_:)), "q"))
        return m
    }

    private static func fileMenu() -> NSMenu {
        let m = NSMenu()
        m.addItem(item("New Window", #selector(AppDelegate.newStartWindow(_:)), "n"))
        m.addItem(item("Open\u{2026}", #selector(AppDelegate.openDocument(_:)), "o"))
        // NSDocumentController fills the menu that holds "Clear Menu" with recent files.
        let recent = NSMenuItem(title: "Open Recent", action: nil, keyEquivalent: "")
        let recentMenu = NSMenu(title: "Open Recent")
        recentMenu.addItem(item("Clear Menu", #selector(NSDocumentController.clearRecentDocuments(_:))))
        recent.submenu = recentMenu
        m.addItem(recent)
        m.addItem(item("Open the Sample", #selector(AppDelegate.openSampleAction(_:))))
        m.addItem(.separator())
        m.addItem(item("Close", #selector(NSWindow.performClose(_:)), "w"))
        m.addItem(.separator())
        m.addItem(item("Use New Version\u{2026}", #selector(WebWindowController.useNewVersion(_:))))
        m.addItem(ui("Copy Change List", .copyChangeList))
        m.addItem(item("Show Notes Folder", #selector(WebWindowController.showNotesFolder(_:)), "r", [.command, .option]))
        m.addItem(.separator())
        m.addItem(item("Remove Review\u{2026}", #selector(WebWindowController.removeReview(_:))))
        return m
    }

    private static func editMenu() -> NSMenu {
        let m = NSMenu()
        m.addItem(item("Undo", #selector(WebWindowController.undoAction(_:)), "z"))
        m.addItem(item("Redo", #selector(WebWindowController.redoAction(_:)), "z", [.command, .shift]))
        m.addItem(.separator())
        m.addItem(item("Cut", #selector(NSText.cut(_:)), "x"))
        m.addItem(item("Copy", #selector(NSText.copy(_:)), "c"))
        m.addItem(item("Paste", #selector(NSText.paste(_:)), "v"))
        m.addItem(item("Select All", #selector(NSText.selectAll(_:)), "a"))
        return m
    }

    private static func viewMenu() -> NSMenu {
        let m = NSMenu()
        m.addItem(ui("Zoom In", .zoomIn, "+"))
        let zoomInAlt = ui("Zoom In", .zoomIn, "=")
        zoomInAlt.isHidden = true
        zoomInAlt.allowsKeyEquivalentWhenHidden = true
        m.addItem(zoomInAlt)
        m.addItem(ui("Zoom Out", .zoomOut, "-"))
        m.addItem(ui("Actual Size", .zoomReset, "0"))
        m.addItem(.separator())
        m.addItem(ui("Toggle Sidebar", .toggleSidebar, "s", [.command, .control]))
        m.addItem(.separator())
        m.addItem(item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]))
        return m
    }

    private static func reviewMenu() -> NSMenu {
        let m = NSMenu()
        m.addItem(ui("Send to Agent", .send, "\r"))
        m.addItem(ui("Make Next Version", .makeVersion, "\r", [.command, .shift]))
        m.addItem(.separator())
        m.addItem(ui("Note on Whole Document", .wholeDocumentNote, "n", [.command, .shift]))
        m.addItem(.separator())
        m.addItem(ui("Connect an Agent\u{2026}", .connect))
        return m
    }

    private static func windowMenu() -> NSMenu {
        let m = NSMenu()
        m.addItem(item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"))
        m.addItem(item("Zoom", #selector(NSWindow.performZoom(_:))))
        m.addItem(.separator())
        m.addItem(item("Bring All to Front", #selector(NSApplication.arrangeInFront(_:))))
        return m
    }

    private static func helpMenu() -> NSMenu {
        let m = NSMenu()
        m.addItem(item("Heresay Website", #selector(AppDelegate.showWebsite(_:))))
        m.addItem(item("Releases", #selector(AppDelegate.showReleases(_:))))
        m.addItem(item("Acknowledgements", #selector(AppDelegate.showAbout(_:))))
        return m
    }
}
