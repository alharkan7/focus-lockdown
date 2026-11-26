import AppKit
import CoreGraphics
import Foundation

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: swift generate_icon.swift <output.icns>\n", stderr)
    exit(2)
}

let outputICNS = URL(fileURLWithPath: CommandLine.arguments[1])
let tempIconset = FileManager.default.temporaryDirectory
    .appendingPathComponent("SignalBrowser-\(UUID().uuidString).iconset", isDirectory: true)
try FileManager.default.createDirectory(at: tempIconset, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: tempIconset) }

func renderIcon(pixelSize: Int) -> Data {
    let size = CGFloat(pixelSize)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: pixelSize,
        height: pixelSize,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        fatalError("Failed to create CGContext")
    }

    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)

    // macOS HIG icon canvas margin (~9.8% inset for Big Sur / Sonoma / Tahoe squircle)
    let inset = size * 0.095
    let rect = CGRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2)
    let cornerRadius = rect.width * 0.225
    let bgPath = CGPath(roundedRect: rect, cornerWidth: cornerRadius, cornerHeight: cornerRadius, transform: nil)

    // Subtle drop shadow
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -size * 0.018), blur: size * 0.032, color: CGColor(red: 0, green: 0, blue: 0, alpha: 0.42))
    ctx.addPath(bgPath)
    ctx.setFillColor(CGColor(red: 0.067, green: 0.090, blue: 0.165, alpha: 1.0)) // #11172A
    ctx.fillPath()
    ctx.restoreGState()

    // Clip to squircle for gradient + inner rim
    ctx.saveGState()
    ctx.addPath(bgPath)
    ctx.clip()

    let gradColors = [
        CGColor(red: 0.098, green: 0.141, blue: 0.275, alpha: 1.0), // #192446 top
        CGColor(red: 0.055, green: 0.075, blue: 0.141, alpha: 1.0)  // #0E1324 bottom
    ] as CFArray
    if let gradient = CGGradient(colorsSpace: colorSpace, colors: gradColors, locations: [0.0, 1.0]) {
        ctx.drawLinearGradient(
            gradient,
            start: CGPoint(x: size * 0.5, y: rect.maxY),
            end: CGPoint(x: size * 0.5, y: rect.minY),
            options: []
        )
    }

    // Soft radial accent glow behind the signal ring
    let center = CGPoint(x: size * 0.5, y: size * 0.5)
    let glowColors = [
        CGColor(red: 0.357, green: 0.549, blue: 1.0, alpha: 0.26), // #5B8CFF glow
        CGColor(red: 0.357, green: 0.549, blue: 1.0, alpha: 0.0)
    ] as CFArray
    if let radial = CGGradient(colorsSpace: colorSpace, colors: glowColors, locations: [0.0, 1.0]) {
        ctx.drawRadialGradient(
            radial,
            startCenter: center,
            startRadius: size * 0.04,
            endCenter: center,
            endRadius: size * 0.40,
            options: []
        )
    }

    // Subtle inner rim highlight
    ctx.addPath(bgPath)
    ctx.setStrokeColor(CGColor(red: 0.54, green: 0.70, blue: 1.0, alpha: 0.18))
    ctx.setLineWidth(max(1.0, size * 0.012))
    ctx.strokePath()
    ctx.restoreGState()

    // Concentric outer faint signal wave ring
    let outerRadius = size * 0.305
    ctx.saveGState()
    ctx.setStrokeColor(CGColor(red: 0.357, green: 0.549, blue: 1.0, alpha: 0.22))
    ctx.setLineWidth(max(1.0, size * 0.016))
    ctx.addArc(center: center, radius: outerRadius, startAngle: 0, endAngle: .pi * 2, clockwise: false)
    ctx.strokePath()
    ctx.restoreGState()

    // Primary #5B8CFF precision ring (matches Android SignalBrowser brand mark)
    let ringRadius = size * 0.215
    ctx.saveGState()
    ctx.setShadow(offset: .zero, blur: size * 0.035, color: CGColor(red: 0.357, green: 0.549, blue: 1.0, alpha: 0.55))
    ctx.setStrokeColor(CGColor(red: 0.357, green: 0.549, blue: 1.0, alpha: 1.0)) // #5B8CFF
    ctx.setLineWidth(max(1.5, size * 0.068))
    ctx.addArc(center: center, radius: ringRadius, startAngle: 0, endAngle: .pi * 2, clockwise: false)
    ctx.strokePath()
    ctx.restoreGState()

    // Crisp #F2F4F8 center diamond spark
    let d = size * 0.098
    ctx.saveGState()
    ctx.setShadow(offset: .zero, blur: size * 0.015, color: CGColor(red: 0.95, green: 0.96, blue: 0.98, alpha: 0.45))
    ctx.beginPath()
    ctx.move(to: CGPoint(x: center.x, y: center.y + d))
    ctx.addLine(to: CGPoint(x: center.x + d, y: center.y))
    ctx.addLine(to: CGPoint(x: center.x, y: center.y - d))
    ctx.addLine(to: CGPoint(x: center.x - d, y: center.y))
    ctx.closePath()
    ctx.setFillColor(CGColor(red: 0.949, green: 0.957, blue: 0.973, alpha: 1.0)) // #F2F4F8
    ctx.fillPath()
    ctx.restoreGState()

    guard let cgImage = ctx.makeImage() else {
        fatalError("Failed to make CGImage")
    }
    let rep = NSBitmapImageRep(cgImage: cgImage)
    guard let png = rep.representation(using: .png, properties: [:]) else {
        fatalError("Failed to encode PNG")
    }
    return png
}

let specs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024)
]

for (filename, px) in specs {
    let png = renderIcon(pixelSize: px)
    try png.write(to: tempIconset.appendingPathComponent(filename))
}

let proc = Process()
proc.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
proc.arguments = ["-c", "icns", tempIconset.path, "-o", outputICNS.path]
try proc.run()
proc.waitUntilExit()
if proc.terminationStatus != 0 {
    fputs("iconutil failed with status \(proc.terminationStatus)\n", stderr)
    exit(proc.terminationStatus)
}
