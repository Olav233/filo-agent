//! Literal path hints from simple Bash commands. The core receives the original command.

enum Token<'a> {
    Word(&'a str),
    Redirect,
}

pub(super) fn candidates(command: &str) -> Vec<String> {
    let Some(tokens) = tokenize(command.trim()) else {
        return Vec::new();
    };
    let mut words = tokens.into_iter();
    let mut paths = Vec::new();
    let mut command_seen = false;
    let mut file_operands = false;
    let mut redirect = false;
    let mut end_options = false;
    for token in &mut words {
        let Token::Word(word) = token else {
            if redirect {
                return Vec::new();
            }
            redirect = true;
            continue;
        };
        let Some(mut parsed) = shlex::split(word) else {
            return Vec::new();
        };
        if parsed.len() != 1 {
            return Vec::new();
        }
        let word = parsed.pop().expect("one word");
        if redirect {
            paths.push(word);
            redirect = false;
        } else if !command_seen {
            command_seen = true;
            let executable = word.rsplit(['/', '\\']).next().unwrap_or(&word);
            file_operands = matches!(
                executable,
                "rm" | "cp" | "mv" | "rm.exe" | "cp.exe" | "mv.exe"
            );
        } else if file_operands {
            if !end_options && word == "--" {
                end_options = true;
            } else if end_options || !word.starts_with('-') {
                paths.push(word);
            }
        }
    }
    if redirect { Vec::new() } else { paths }
}

fn tokenize(command: &str) -> Option<Vec<Token<'_>>> {
    let mut tokens = Vec::new();
    let mut quote = None;
    let mut escaped = false;
    let mut start = None;
    let mut chars = command.char_indices().peekable();
    while let Some((at, ch)) = chars.next() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' && quote != Some('\'') {
            start.get_or_insert(at);
            escaped = true;
            continue;
        }
        if let Some(open) = quote {
            if ch == open {
                quote = None;
            }
            continue;
        }
        match ch {
            '"' | '\'' => {
                start.get_or_insert(at);
                quote = Some(ch);
            }
            '#' if start.is_none() => break,
            ';' | '|' | '&' | '\n' | '\r' | '(' | ')' => return None,
            '<' | '>' => {
                if let Some(from) = start.take() {
                    let word = &command[from..at];
                    if !word.bytes().all(|byte| byte.is_ascii_digit()) {
                        tokens.push(Token::Word(word));
                    }
                }
                if chars.peek().is_some_and(|&(_, next)| next == '>') && ch == '>' {
                    chars.next();
                }
                if chars
                    .peek()
                    .is_some_and(|&(_, next)| matches!(next, '<' | '>' | '&' | '|'))
                {
                    return None;
                }
                tokens.push(Token::Redirect);
            }
            ' ' | '\t' => {
                if let Some(from) = start.take() {
                    tokens.push(Token::Word(&command[from..at]));
                }
            }
            _ => {
                start.get_or_insert(at);
            }
        }
    }
    if quote.is_some() || escaped {
        return None;
    }
    if let Some(from) = start {
        tokens.push(Token::Word(&command[from..]));
    }
    Some(tokens)
}

#[cfg(any(windows, test))]
pub(super) fn windows_bash_path(path: &str) -> Option<String> {
    if path.starts_with("//") {
        return Some(path.into());
    }
    if let Some(stripped) = path.strip_prefix('/') {
        let (drive, rest) = stripped.split_once('/').unwrap_or((stripped, ""));
        if drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic() {
            return Some(format!("{}:/{rest}", drive.to_ascii_uppercase()));
        }
        return None;
    }
    // Drive-relative paths depend on per-drive process state.
    let bytes = path.as_bytes();
    if bytes.get(1) == Some(&b':') && !matches!(bytes.get(2), Some(b'/' | b'\\')) {
        return None;
    }
    Some(path.into())
}

#[cfg(any(windows, test))]
pub(super) fn windows_wire_path(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = path.strip_prefix(r"\\?\")
        && rest.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && rest.as_bytes().get(1) == Some(&b':')
    {
        return rest.into();
    }
    path.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_git_bash_drives_and_windows_wire_paths() {
        assert_eq!(
            windows_bash_path("/d/My Project/a.txt").as_deref(),
            Some("D:/My Project/a.txt")
        );
        assert_eq!(
            windows_bash_path(r"C:\Work\test").as_deref(),
            Some(r"C:\Work\test")
        );
        assert_eq!(
            windows_bash_path("//server/share/a").as_deref(),
            Some("//server/share/a")
        );
        assert_eq!(windows_bash_path("/usr/bin"), None);
        assert_eq!(windows_bash_path("D:relative"), None);
        assert_eq!(windows_wire_path(r"\\?\C:\Work\test"), r"C:\Work\test");
        assert_eq!(
            windows_wire_path(r"\\?\UNC\server\share\test"),
            r"\\server\share\test"
        );
    }
}
