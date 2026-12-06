// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "SeneschalCore",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [.library(name: "SeneschalCore", targets: ["SeneschalCore"])],
    targets: [
        .target(name: "SeneschalCore"),
        .testTarget(name: "SeneschalCoreTests", dependencies: ["SeneschalCore"], resources: [.copy("Fixtures")]),
    ]
)
