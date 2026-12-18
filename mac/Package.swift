// swift-tools-version:6.0
// Heresay's Mac app, its MCP helper and the core they share. Apple frameworks only: no package dependencies.
import PackageDescription

let package = Package(
    name: "Heresay",
    platforms: [.macOS(.v15)],
    products: [
        .executable(name: "Heresay", targets: ["Heresay"]),
        .executable(name: "heresay-mcp", targets: ["HeresayMCP"]),
    ],
    targets: [
        // Shared by the app and the MCP helper: protocol models, the review folder, normalising, anchoring, status.
        .target(name: "HeresayCore"),
        // The AppKit app: window, web view, scheme, bridge, recorder, speech, menus.
        .executableTarget(name: "Heresay", dependencies: ["HeresayCore"]),
        // The stdio MCP server and `check`. Foundation and HeresayCore only.
        .executableTarget(name: "HeresayMCP", dependencies: ["HeresayCore"]),
        .testTarget(name: "HeresayCoreTests", dependencies: ["HeresayCore"]),
        .testTarget(name: "HeresayMCPTests", dependencies: ["HeresayMCP", "HeresayCore"]),
        .testTarget(name: "HeresayAppTests", dependencies: ["Heresay", "HeresayCore"]),
    ]
)
