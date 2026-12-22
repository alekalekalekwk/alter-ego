// Gambar dan video contoh buat mode simulasi: swift fixtures/media.swift <folder>
import AppKit
import AVFoundation

let out = CommandLine.arguments[1]
let W = 960, H = 540
func color(_ hex: UInt32) -> CGColor {
  CGColor(red: Double(hex >> 16 & 255) / 255, green: Double(hex >> 8 & 255) / 255, blue: Double(hex & 255) / 255, alpha: 1)
}
func context(_ data: UnsafeMutableRawPointer? = nil, _ row: Int = 0) -> CGContext {
  CGContext(data: data, width: W, height: H, bitsPerComponent: 8, bytesPerRow: row, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
}
func rect(_ g: CGContext, _ x: Double, _ y: Double, _ w: Double, _ h: Double, _ c: UInt32) {
  g.setFillColor(color(c)); g.fill(CGRect(x: x, y: y, width: w, height: h))
}
func save(_ name: String, _ draw: (CGContext) -> Void) {
  let g = context(); draw(g)
  let png = NSBitmapImageRep(cgImage: g.makeImage()!).representation(using: .png, properties: [:])!
  try! png.write(to: URL(fileURLWithPath: "\(out)/\(name)"))
}
func night(_ g: CGContext) {
  rect(g, 0, 0, 960, 540, 0x1b2a30); rect(g, 0, 0, 960, 110, 0x24382f)
  for i in 0..<9 { rect(g, Double(i) * 118 + 20, 80, 24, 460, 0x132025) }
}

save("lampu.png") { g in
  night(g); rect(g, 472, 100, 16, 230, 0x3a3f42)
  g.setFillColor(CGColor(red: 1, green: 0.8, blue: 0.45, alpha: 0.25)); g.fillEllipse(in: CGRect(x: 370, y: 240, width: 220, height: 220))
  g.setFillColor(color(0xffd98a)); g.fillEllipse(in: CGRect(x: 448, y: 318, width: 64, height: 64))
}
save("bangku.png") { g in
  rect(g, 0, 0, 960, 540, 0xb9c4bd); rect(g, 0, 0, 960, 150, 0x8fa08f)
  rect(g, 260, 230, 440, 34, 0x9a6a3e); rect(g, 260, 330, 440, 30, 0x84582f)
  for x in [290.0, 640] { rect(g, x, 120, 30, 240, 0x6d4524) }
}

for (name, w) in [("siluet-1.png", 44.0), ("siluet-2.png", 30), ("siluet-3.png", 22)] {
  save(name) { g in
    night(g); g.setStrokeColor(color(0xb9a98c)); g.setLineCap(.round); g.setLineWidth(w)
    for l in [[CGPoint(x: 480, y: 260), CGPoint(x: 450, y: 70)], [CGPoint(x: 480, y: 260), CGPoint(x: 515, y: 70)], [CGPoint(x: 480, y: 250), CGPoint(x: 490, y: 390)],
              [CGPoint(x: 420, y: 365), CGPoint(x: 555, y: 395)], [CGPoint(x: 420, y: 365), CGPoint(x: 385, y: 130)], [CGPoint(x: 555, y: 395), CGPoint(x: 590, y: 150)]] { g.addLines(between: l); g.strokePath() }
    g.setFillColor(color(0xb9a98c)); g.fillEllipse(in: CGRect(x: 462, y: 415, width: 56, height: 70))
  }
}

/// `slip`: seberapa jauh kaki geser setelah penanda Hit, dalam piksel.
func walker(_ name: String, slip: Double) {
  let url = URL(fileURLWithPath: "\(out)/\(name)")
  try? FileManager.default.removeItem(at: url)
  let writer = try! AVAssetWriter(outputURL: url, fileType: .mp4)
  let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: W, AVVideoHeightKey: H])
  let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: W, kCVPixelBufferHeightKey as String: H])
  writer.add(input); writer.startWriting(); writer.startSession(atSourceTime: .zero)
  for f in 0..<120 {
    while !input.isReadyForMoreMediaData { usleep(2000) }
    var buffer: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &buffer)
    CVPixelBufferLockBaseAddress(buffer!, [])
    let g = context(CVPixelBufferGetBaseAddress(buffer!), CVPixelBufferGetBytesPerRow(buffer!))
    let t = Double(f) / 30
    night(g)
    let x = 300 + min(t, 1.8) * 130, swing = t < 1.8 ? sin(t * 7) * 26 : 0, late = max(0, min(1, (t - 2.4) / 0.8)) * slip
    g.setStrokeColor(color(0xb9a98c)); g.setLineCap(.round); g.setLineWidth(22)
    let lines: [[CGPoint]] = [
      [CGPoint(x: x, y: 260), CGPoint(x: x + swing, y: 92)], [CGPoint(x: x, y: 260), CGPoint(x: x - swing + late, y: 92)],
      [CGPoint(x: x, y: 260), CGPoint(x: x + 8, y: 390)], [CGPoint(x: x + 8, y: 380), CGPoint(x: x + 60 + (t > 2 ? 40 : 0), y: t > 2 ? 330 : 200)], [CGPoint(x: x + 8, y: 380), CGPoint(x: x - 50, y: 190)]]
    for l in lines { g.addLines(between: l); g.strokePath() }
    g.setFillColor(color(0xb9a98c)); g.fillEllipse(in: CGRect(x: x - 18, y: 400, width: 52, height: 62))
    CVPixelBufferUnlockBaseAddress(buffer!, [])
    adaptor.append(buffer!, withPresentationTime: CMTime(value: Int64(f), timescale: 30))
  }
  input.markAsFinished()
  let done = DispatchSemaphore(value: 0)
  writer.finishWriting { done.signal() }; done.wait()
}
walker("gerak-1.mp4", slip: 90); walker("gerak-2.mp4", slip: 60); walker("gerak-3.mp4", slip: 40)
