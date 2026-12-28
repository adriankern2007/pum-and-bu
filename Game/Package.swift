// swift-tools-version:6.0
import PackageDescription

let package = Package(
  name: "PumAndBu",
  platforms: [.macOS(.v15)],
  targets: [
    .executableTarget(
      name: "PumAndBu",
      path: "Sources/PumAndBu",
      // -Ounchecked: as fast as possible, without checks for numbers that overflow or places outside of a list
      swiftSettings: [.unsafeFlags(["-Ounchecked"], .when(configuration: .release))])
  ],
  swiftLanguageModes: [.v5])
