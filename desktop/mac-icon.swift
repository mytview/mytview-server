// Makes the Mac-shaped app icon from the square app logo (docs/brand-assets.md, "Desktop app").
//
//   swift desktop/mac-icon.swift <app-logo-square.png> <out.png>
//
// The square logo fills its whole canvas, which is what a phone wants: the phone cuts the shape.
// A Mac before macOS 26 draws an app's icon exactly as the file has it, so there the shape has to
// be in the picture: Apple's grid for a 1024 canvas is a body of 824 with continuous corners of
// radius 185.4, centred, over a soft shadow. Nothing of the design changes: the same picture,
// scaled to the body and cut to that shape. (macOS 26 and later cut every icon to their own shape
// themselves; measured 2026-12-25 on macOS 27, they draw this file and the plain square alike.)
import AppKit
import SwiftUI

let args = CommandLine.arguments
guard args.count == 3,
      let source = NSImage(contentsOfFile: args[1]),
      let picture = source.cgImage(forProposedRect: nil, context: nil, hints: nil)
else {
    fputs("usage: mac-icon <app-logo-square.png> <out.png>\n", stderr)
    exit(2)
}

let side = 1024
let body = CGRect(x: 100, y: 100, width: 824, height: 824)
let shape = RoundedRectangle(cornerRadius: 185.4, style: .continuous).path(in: body).cgPath

guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side, bitsPerSample: 8, samplesPerPixel: 4,
    hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
    let context = NSGraphicsContext(bitmapImageRep: rep)?.cgContext
else {
    fputs("mac-icon: no drawing surface\n", stderr)
    exit(1)
}
rep.size = NSSize(width: side, height: side)

// The shadow of Apple's template: straight down by 12, blurred by 28, half-transparent black.
context.saveGState()
context.setShadow(offset: CGSize(width: 0, height: -12), blur: 28, color: CGColor(gray: 0, alpha: 0.5))
context.addPath(shape)
context.setFillColor(CGColor(gray: 0, alpha: 1))
context.fillPath()
context.restoreGState()

context.saveGState()
context.addPath(shape)
context.clip()
context.interpolationQuality = .high
context.draw(picture, in: body)
context.restoreGState()

guard let png = rep.representation(using: .png, properties: [:]) else {
    fputs("mac-icon: could not encode the picture\n", stderr)
    exit(1)
}
do {
    try png.write(to: URL(fileURLWithPath: args[2]))
} catch {
    fputs("mac-icon: \(error.localizedDescription)\n", stderr)
    exit(1)
}
