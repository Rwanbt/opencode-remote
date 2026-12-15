use std::io::{self, Read, Write};
use std::path::{Component, Path};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let name = std::env::args().nth(1).ok_or("expected module path")?;
    if name.is_empty()
        || name.contains('\\')
        || !Path::new(&name)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
    {
        return Err("invalid relative module path".into());
    }
    // Compile the exact bytes selected by the trust check, never reopen a plugin path.
    let mut source = String::new();
    io::stdin().read_to_string(&mut source)?;
    let bytes = rune_psychoscript::precompile_module_stripped(&name, &source)
        .map_err(|error| error.message)?;
    io::stdout().write_all(&bytes)?;
    Ok(())
}
