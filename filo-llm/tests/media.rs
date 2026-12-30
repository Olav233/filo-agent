use base64::{Engine, engine::general_purpose::STANDARD};
use filo_llm::{ChatMessage, Image, InputContent, ModelFormat, ModelRequest, ToolCall};
use image::{DynamicImage, ImageFormat, ImageReader};
use std::io::Cursor;

fn png(width: u32, height: u32) -> Image {
    let mut data = Cursor::new(Vec::new());
    DynamicImage::new_rgb8(width, height)
        .write_to(&mut data, ImageFormat::Png)
        .unwrap();
    Image {
        mime_type: "image/png".into(),
        data: STANDARD.encode(data.into_inner()),
    }
}

fn dimensions(url: &str) -> (u32, u32) {
    let bytes = STANDARD.decode(url.split_once(',').unwrap().1).unwrap();
    ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .unwrap()
        .into_dimensions()
        .unwrap()
}

fn screenshot(image: Image) -> ModelRequest {
    ModelRequest::new(
        "deepseek-flash",
        vec![
            ChatMessage::User("review layout".into()),
            ChatMessage::Assistant {
                text: None,
                state: None,
                tool_calls: vec![ToolCall {
                    id: "shot".into(),
                    name: "mcp__filo_browser__screenshot".into(),
                    arguments: serde_json::json!({"full_page":true})
                        .as_object()
                        .unwrap()
                        .clone(),
                }],
            },
            ChatMessage::Tool {
                call_id: "shot".into(),
                text: "mobile".into(),
                images: vec![image],
                is_error: false,
            },
        ],
    )
}

#[test]
fn small_payload_tall_screenshot_survives_replay_without_mutating_the_original() {
    let image = png(390, 10000);
    assert!(image.data.len() < 200 * 1024);
    let mut request = screenshot(image.clone());
    for retry in [false, true] {
        if retry {
            request.messages.push(ChatMessage::User("continue".into()));
        }
        let body = request.encode().unwrap();
        let messages = &body["messages"];
        assert_eq!(messages[2]["tool_call_id"], "shot");
        let content = messages[3]["content"].as_array().unwrap();
        assert_eq!(content.len(), 2);
        let url = content[1]["image_url"]["url"].as_str().unwrap();
        assert_eq!(dimensions(url), (78, 2000));
        assert!(url.split_once(',').unwrap().1.len() <= 200 * 1024);
        let ChatMessage::Tool { images, .. } = &request.messages[2] else {
            panic!()
        };
        assert_eq!(images[0].data, image.data);
    }
    let body = request.encode_for(ModelFormat::OpenaiResponses).unwrap();
    assert!(!body.to_string().contains(&image.data));
}

#[test]
fn flash_rechecks_old_images_when_the_fifteenth_image_arrives() {
    let mut request = ModelRequest::new(
        "deepseek-flash",
        vec![
            ChatMessage::UserParts(vec![InputContent::Image(png(100, 5000))]),
            ChatMessage::UserParts(vec![InputContent::Image(png(2, 2)); 13]),
        ],
    );
    let first_size = |r: &ModelRequest| {
        dimensions(
            r.encode().unwrap()["messages"][0]["content"][0]["image_url"]["url"]
                .as_str()
                .unwrap(),
        )
    };
    assert_eq!(first_size(&request), (100, 5000));
    request
        .messages
        .push(ChatMessage::UserParts(vec![InputContent::Image(png(2, 2))]));
    assert_eq!(first_size(&request), (82, 4096));
}

#[test]
fn broken_screenshot_keeps_its_tool_result_and_never_sends_the_payload() {
    let request = screenshot(Image {
        data: "cHJpdmF0ZQ==".into(),
        mime_type: "image/jpeg".into(),
    });
    let body = request.encode().unwrap();
    assert!(!body.to_string().contains("cHJpdmF0ZQ=="));
    assert_eq!(body["messages"][2]["tool_call_id"], "shot");
    let text = body["messages"][2]["content"].as_str().unwrap();
    assert!(text.contains("mobile") && text.contains("image"));
}

#[test]
fn noisy_browser_image_is_compressed_even_when_dimensions_fit() {
    let mut state: u32 = 7;
    let raster = image::RgbImage::from_fn(500, 500, |_, _| {
        state = state.wrapping_mul(1664525).wrapping_add(1013904223);
        let [_, r, g, b] = state.to_le_bytes();
        image::Rgb([r, g, b])
    });
    let mut data = Cursor::new(Vec::new());
    raster.write_to(&mut data, ImageFormat::Png).unwrap();
    let image = Image {
        mime_type: "image/png".into(),
        data: STANDARD.encode(data.into_inner()),
    };
    assert!(image.data.len() > 200 * 1024);
    let mut request = screenshot(image);
    request.model = "other-vision-model".into();
    let body = request.encode().unwrap();
    let url = body["messages"][3]["content"][1]["image_url"]["url"]
        .as_str()
        .unwrap();
    assert!(url.starts_with("data:image/jpeg;base64,"));
    assert!(url.split_once(',').unwrap().1.len() <= 200 * 1024);
    assert!(dimensions(url).0 > 0);
}

#[test]
fn flash_never_silently_discards_an_oversized_current_batch() {
    let request = ModelRequest::new(
        "deepseek-flash",
        vec![ChatMessage::UserParts(vec![
            InputContent::Image(png(2, 2));
            601
        ])],
    );
    assert_eq!(
        request.encode().unwrap_err(),
        filo_llm::ModelError::MediaBudget
    );
}

#[test]
fn oversize_computer_frame_cannot_silently_change_coordinate_scale() {
    let mut request = screenshot(png(10, 9000));
    let ChatMessage::Assistant { tool_calls, .. } = &mut request.messages[1] else {
        panic!()
    };
    tool_calls[0].name = "mcp__filo_cua__observe".into();
    let body = request.encode().unwrap();
    assert!(!body.to_string().contains("data:image"));
    assert!(
        body["messages"][2]["content"]
            .as_str()
            .unwrap()
            .contains("image omitted")
    );
}
