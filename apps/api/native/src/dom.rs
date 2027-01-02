//! Parsing and writing HTML trees without recursion.
//!
//! kuchikiki recurses once per level in two places, so a small page with about
//! 10,000 nested tags overflows the stack of the worker thread. That ends the
//! whole process; it is not an error that can be caught.
//! 1. Turning a tree into text (`NodeRef::to_string`): use [`to_html`].
//! 2. Dropping nested `<template>` contents: use [`parse`].

use html5ever::serialize::{serialize, Serialize, SerializeOpts, Serializer, TraversalScope};
use html5ever::QualName;
use kuchikiki::{iter::NodeEdge, parse_html, traits::TendrilSink, NodeData, NodeRef};
use std::ops::Deref;

/// A parsed page that can be dropped at any depth. Keep it until the last use
/// of the document.
pub struct Page {
  // Fields are dropped in this order: the document first, then the contents of
  // its templates from the outside in, each one after the template it is in.
  document: NodeRef,
  _templates: Vec<NodeRef>,
}

impl Deref for Page {
  type Target = NodeRef;

  fn deref(&self) -> &NodeRef {
    &self.document
  }
}

pub fn parse(html: &str) -> Page {
  let document = parse_html().one(html);
  let mut templates = Vec::new();
  collect_templates(&document, &mut templates);
  let mut next = 0;
  while next < templates.len() {
    let contents = templates[next].clone();
    collect_templates(&contents, &mut templates);
    next += 1;
  }
  Page {
    document,
    _templates: templates,
  }
}

fn collect_templates(root: &NodeRef, templates: &mut Vec<NodeRef>) {
  for node in root.inclusive_descendants() {
    if let Some(contents) = node
      .as_element()
      .and_then(|element| element.template_contents.as_ref())
    {
      templates.push(contents.clone());
    }
  }
}

struct Tree<'a>(&'a NodeRef);

// The same calls in the same order as kuchikiki's own `Serialize for NodeRef`,
// in a loop.
impl Serialize for Tree<'_> {
  fn serialize<S: Serializer>(&self, out: &mut S, _: TraversalScope) -> std::io::Result<()> {
    for edge in self.0.traverse_inclusive() {
      match edge {
        NodeEdge::Start(node) => match node.data() {
          NodeData::Element(element) => {
            let attributes = element.attributes.borrow();
            let attributes: Vec<_> = attributes
              .map
              .iter()
              .map(|(name, attribute)| {
                (
                  QualName::new(
                    attribute.prefix.clone(),
                    name.ns.clone(),
                    name.local.clone(),
                  ),
                  attribute.value.as_str(),
                )
              })
              .collect();
            out.start_elem(
              element.name.clone(),
              attributes.iter().map(|(name, value)| (name, *value)),
            )?;
          }
          NodeData::Text(text) => out.write_text(&text.borrow())?,
          NodeData::Comment(text) => out.write_comment(&text.borrow())?,
          NodeData::Doctype(doctype) => out.write_doctype(&doctype.name)?,
          NodeData::ProcessingInstruction(contents) => {
            let contents = contents.borrow();
            out.write_processing_instruction(&contents.0, &contents.1)?;
          }
          NodeData::Document(_) | NodeData::DocumentFragment => {}
        },
        NodeEdge::End(node) => {
          if let NodeData::Element(element) = node.data() {
            out.end_elem(element.name.clone())?;
          }
        }
      }
    }
    Ok(())
  }
}

/// The HTML of a tree, byte for byte what `NodeRef::to_string` gives.
pub fn to_html(node: &NodeRef) -> std::io::Result<String> {
  let mut out = Vec::new();
  serialize(
    &mut out,
    &Tree(node),
    SerializeOpts {
      traversal_scope: TraversalScope::IncludeNode,
      ..Default::default()
    },
  )?;
  String::from_utf8(out).map_err(std::io::Error::other)
}

#[cfg(test)]
mod tests {
  use super::*;

  // Blocking tasks of the addon run on threads with this stack.
  fn on_small_stack(f: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new()
      .stack_size(2 << 20)
      .spawn(f)
      .unwrap()
      .join()
      .unwrap();
  }

  #[test]
  fn deep_trees_are_written_and_dropped() {
    on_small_stack(|| {
      let page = parse(&format!("{}BOTTOM", "<div>".repeat(12_000)));
      let html = to_html(&page).unwrap();
      assert!(html.contains("BOTTOM"));
      assert_eq!(html.matches("</div>").count(), 12_000);
    });
  }

  #[test]
  fn deep_templates_are_dropped() {
    on_small_stack(|| {
      let page = parse(&"<div><template>".repeat(12_000));
      assert_eq!(page._templates.len(), 12_000);
    });
  }

  #[test]
  fn writes_the_same_html_as_kuchikiki() {
    for html in [
      "",
      "text",
      "<!DOCTYPE html><html lang=\"de\"><head><title>a &amp; b</title></head><body class='x'>c</body></html>",
      "<br><hr><img src=a.png alt='\"q\" &amp; &lt;'><input disabled><wbr>",
      "<script>if (a < b && c) {}</script><style>a > b {}</style><noscript><p>&lt;</p></noscript>",
      "<xmp><b>&amp;</b></xmp><iframe><b>&amp;</b></iframe><noembed>&amp;<i></noembed><noframes>&amp;<i></noframes>",
      "<svg viewBox='0 0 1 1'><style>a > b</style><script>a < b</script><use xlink:href='#a' xml:lang=en /><title>&lt;</title></svg>",
      "<math><mi>x</mi><annotation-xml encoding='text/html'><p>y</p></annotation-xml></math>",
      "<template><p>gone</p><template>inner</template></template><p>kept</p>",
      "<pre>\n\nx</pre><textarea>\n\n&lt;a&gt;</textarea><listing>\n\nx</listing>",
      "<!-- c --><?php echo 1 ?><p>&nbsp;\u{a0}\u{1}\u{0}</p>",
      "<table><td>a<table><td>b</table>c</table><select><option>a<option>b</select>",
      "<p>a<plaintext><b>&amp;",
    ] {
      let page = parse(html);
      for node in page.inclusive_descendants() {
        assert_eq!(to_html(&node).unwrap(), node.to_string(), "{html}");
      }
    }
  }
}
