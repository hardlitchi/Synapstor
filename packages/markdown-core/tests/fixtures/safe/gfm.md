GFM examples
============

Setext level two
----------------

## ATX with closing hashes ##

#hashtag is not a heading.

Paragraph line one
line two with a soft break
line three with a hard break  
line four with a backslash break\
line five.

*em* _em_ **strong** __strong__ ***both*** ~~del~~ ~single~
**strong with *nested em* inside** and *em with **strong** inside*
snake_case_word stays text, 2*3*4 is emphasis, and `code with *stars*`.
`` code with ` backtick `` and ```three```.

Escapes: \! \" \# \$ \% \& \' \( \) \* \+ \, \- \. \/ \: \; \< \= \> \? \@ \[ \\ \] \^ \_ \` \{ \| \} \~
A backslash before a letter \a stays.

Entities: &amp; &copy; &#35; &#x1F600; &nbsp;

Inline <span class="x">HTML</span> and <!-- a comment --> stay.

Links: [inline](https://example.com "Title"), [relative](../a/b.md#sec), [empty]().
[angle](<a b.md>), [nested (parens)](https://en.wikipedia.org/wiki/Foo_(bar)).
Reference: [full][ref], [collapsed][], [shortcut], and [Case Insensitive][REF].
Images: ![alt text](img/a.png "t") and ![ref image][logo].
Autolinks: <https://example.com/x?y=1>, <mailto:a@example.com>, <someone@example.com>.
Bare: https://example.com/path, www.example.com, and https://example.com/a_(b)).
Not a link: [unknown ref] and [x] stay.

[ref]: https://example.com/ref
[collapsed]: <https://example.com/c> 'single'
[shortcut]: /s
[logo]: img/logo.svg (Logo)

* star item
* second

+ plus item
+ second

- dash
- [ ] todo
- [x] done
- [X] Done upper
  - nested
    - deeper

    paragraph inside item

  back to second level paragraph

1. one
2. two
3) paren three
10. ten

5. starts at five
6. six

- loose item one

- loose item two

> quote line
>
> second paragraph
> > nested quote

> [!TIP]
> Alert body.

> [!caution]
> lower-case alert marker.

| a | b | c | d |
|---|:--|:-:|--:|
| 1 | 2 | 3 | 4 |
| `|` in code | \| escaped | | empty cell |

no | outer | pipes
-- | ----- | -----
x | y | z

    indented code
      keeps indentation

~~~python title="a.py"
print("tilde fence")
~~~

````markdown
```js
nested fence
```
````

```
no info string
```

***
- - -
_____

<div align="center">
  <img src="x.png">

  <p>blank line inside div</p>
</div>

Footnote ref[^1] and another[^note].

[^1]: The footnote.
[^note]: Multi-line footnote
    continues here.

Term line:

- **保管庫** — ひとつのリポジトリ。

Final paragraph without trailing newline handled elsewhere.
