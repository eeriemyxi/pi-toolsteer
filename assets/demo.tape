# Renders assets/demo.gif. Run assets/demo/record.sh instead of invoking this
# directly: the script supplies the mock model, the demo project and the paths.

Output demo.gif

Set Shell "bash"
Set FontFamily "JetBrains Mono"
Set FontSize 15
Set Width 1400
Set Height 820
Set Padding 16
Set BorderRadius 8
Set WindowBar Rings
Set WindowBarSize 28
Set Theme "GruvboxDark"
Set TypingSpeed 20ms
Set Framerate 30

# A short, clean prompt; the real one depends on the recording machine.
# Anything between Hide and Show is left out of the recording.
Hide
Type "PS1='\[\e[1;32m\]demo-app\[\e[0m\] $ '"
Enter
Sleep 200ms
Type "clear"
Enter
Sleep 400ms
Show
Sleep 1s

# Steer: the model uses bash cat, the correction points it at the read tool.
Type "pi"
Enter
Sleep 3500ms

Type "what does src/auth.ts do?"
Enter
Sleep 4500ms

# Block: from here on, flagged commands are refused instead of annotated.
Type "/tool-discipline mode block"
Enter
Sleep 400ms
Enter
Sleep 3000ms

Type "rename the TODO in src/auth.ts to @todo"
Enter
Sleep 6500ms

# Escape hatch: a marker plus a reason lets the sed call through on purpose.
Type "just sed src/generated.ts, it is codegen output"
Enter
Sleep 3500ms

# The rule set, then a dry run of the matcher on a compound command.
Type "/tool-discipline rules"
Enter
Sleep 400ms
Enter
Sleep 3500ms

Type "/tool-discipline test find src -name '*.ts' && cat package.json"
Enter
Sleep 400ms
Enter
Sleep 4000ms
Sleep 1500ms
