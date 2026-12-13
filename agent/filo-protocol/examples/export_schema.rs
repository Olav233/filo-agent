fn main() -> Result<(), Box<dyn std::error::Error>> {
    let schema = filo_protocol::message_schema();
    println!("{}", serde_json::to_string_pretty(&schema)?);
    Ok(())
}
