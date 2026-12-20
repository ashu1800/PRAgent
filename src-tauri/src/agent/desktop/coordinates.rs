//! 模型侧相对刻度和宿主截图像素的换算，不依赖模型名称。

/// 模型给出的 0..1000 整数坐标映射到 0..dim-1 像素；500 落在偶数宽高的正中心，
/// 1000 映射到 dim-1。
pub(super) fn relative_to_pixel(value: u64, dim: u32) -> Option<u32> {
    if value > 1000 || dim == 0 {
        return None;
    }
    let last = u64::from(dim - 1);
    Some(((value * last + 500) / 1000) as u32)
}

/// 像素坐标回写为 0..1000 相对坐标，端点映射为 0 与 1000。
pub(super) fn pixel_to_relative(pixel: u32, dim: u32) -> u64 {
    if dim <= 1 {
        return 0;
    }
    let last = u64::from(dim - 1);
    let pixel = u64::from(pixel.min(dim - 1));
    ((pixel * 1000) / last).min(1000)
}

/// 控件边界的长度从像素换算到同一 0..1000 相对尺度。
pub(super) fn pixel_length_to_relative(length: u32, dim: u32) -> u64 {
    if dim <= 1 {
        return 0;
    }
    let last = u64::from(dim - 1);
    ((u64::from(length) * 1000) / last).min(1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_and_pixel_endpoints_round_trip() {
        assert_eq!(relative_to_pixel(0, 1280), Some(0));
        assert_eq!(relative_to_pixel(1000, 1280), Some(1279));
        assert_eq!(relative_to_pixel(500, 1280), Some(640));
        assert_eq!(relative_to_pixel(500, 800), Some(400));
        assert_eq!(relative_to_pixel(1001, 1280), None);
        assert_eq!(relative_to_pixel(0, 0), None);
        assert_eq!(pixel_to_relative(0, 1280), 0);
        assert_eq!(pixel_to_relative(640, 1280), 500);
        assert_eq!(pixel_to_relative(400, 800), 500);
        assert_eq!(pixel_to_relative(1279, 1280), 1000);
        assert_eq!(pixel_length_to_relative(128, 1280), 100);
        assert_eq!(pixel_length_to_relative(80, 800), 100);
    }
}
