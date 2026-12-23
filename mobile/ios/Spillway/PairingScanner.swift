import AVFoundation
import VisionKit

@MainActor
final class PairingScanner: NSObject, DataScannerViewControllerDelegate {
    private var result: CheckedContinuation<String?, Error>?
    private weak var scanner: DataScannerViewController?
    private var accepts: (String) -> Bool = { _ in false }

    /// The first QR code `accepts` allows; nil when cancelled.
    func scan(from controller: UIViewController, title: String, accepts: @escaping (String) -> Bool) async throws -> String? {
        guard DataScannerViewController.isSupported else { throw CompanionError.cameraUnavailable }
        let allowed = await AVCaptureDevice.requestAccess(for: .video)
        guard allowed else { throw CompanionError.cameraDenied }
        guard DataScannerViewController.isAvailable, controller.presentedViewController == nil else {
            throw CompanionError.cameraUnavailable
        }
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])])
        scanner.delegate = self
        scanner.title = title
        self.accepts = accepts
        scanner.navigationItem.leftBarButtonItem = UIBarButtonItem(
            barButtonSystemItem: .cancel, target: self, action: #selector(cancel)
        )
        self.scanner = scanner
        let sheet = UINavigationController(rootViewController: scanner)
        sheet.isModalInPresentation = true
        return try await withCheckedThrowingContinuation { continuation in
            result = continuation
            controller.present(sheet, animated: true) {
                do { try scanner.startScanning() }
                catch { self.finish(.failure(CompanionError.cameraUnavailable)) }
            }
        }
    }

    func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
        for item in addedItems {
            if case let .barcode(barcode) = item, let code = barcode.payloadStringValue,
               accepts(code) {
                finish(.success(code))
                return
            }
        }
    }

    func dataScanner(_ dataScanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
        finish(.failure(CompanionError.cameraUnavailable))
    }

    @objc private func cancel() { finish(.success(nil)) }

    private func finish(_ outcome: Result<String?, Error>) {
        guard let continuation = result else { return }
        result = nil
        scanner?.stopScanning()
        if let sheet = scanner?.navigationController {
            sheet.dismiss(animated: true) { continuation.resume(with: outcome) }
        } else {
            continuation.resume(with: outcome)
        }
    }
}
