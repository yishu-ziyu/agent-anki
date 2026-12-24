use objc2::{rc::autoreleasepool, runtime::AnyObject, AnyThread};
use objc2_core_foundation::CGPoint;
use objc2_foundation::{NSArray, NSData, NSDictionary, NSString};
use objc2_vision::{
    VNImageOption, VNImageRequestHandler, VNRecognizeTextRequest, VNRequest,
    VNRequestTextRecognitionLevel,
};
use serde::Serialize;

/// One line of text and its corners, in picture pixels with y growing downwards.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisionLine {
    text: String,
    top_left: [f64; 2],
    top_right: [f64; 2],
    bottom_left: [f64; 2],
}

const LANGUAGES: [&str; 3] = ["zh-Hans", "zh-Hant", "en-US"];

/// Read the text on a PNG or JPEG with the recogniser that comes with macOS.
pub fn recognize(image: &[u8], width: f64, height: f64) -> Result<Vec<VisionLine>, String> {
    autoreleasepool(|_| {
        let request = VNRecognizeTextRequest::new();
        request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
        let languages = LANGUAGES.map(NSString::from_str);
        request.setRecognitionLanguages(&NSArray::from_retained_slice(&languages));
        request.setUsesLanguageCorrection(true);

        let data = NSData::with_bytes(image);
        let options = NSDictionary::<VNImageOption, AnyObject>::new();
        let handler = VNImageRequestHandler::initWithData_options(
            VNImageRequestHandler::alloc(),
            &data,
            &options,
        );
        let requests = NSArray::<VNRequest>::from_slice(&[&request]);
        handler
            .performRequests_error(&requests)
            .map_err(|e| e.localizedDescription().to_string())?;

        // Vision counts from the bottom left corner, with the whole picture being 1 by 1.
        let pixel = |p: CGPoint| [p.x * width, (1.0 - p.y) * height];
        let Some(found) = request.results() else {
            return Ok(Vec::new());
        };
        Ok(found
            .iter()
            .filter_map(|line| {
                let best = line.topCandidates(1).firstObject()?;
                // SAFETY: plain getters on an observation that `found` keeps alive.
                let (tl, tr, bl) = unsafe { (line.topLeft(), line.topRight(), line.bottomLeft()) };
                Some(VisionLine {
                    text: best.string().to_string(),
                    top_left: pixel(tl),
                    top_right: pixel(tr),
                    bottom_left: pixel(bl),
                })
            })
            .collect())
    })
}
