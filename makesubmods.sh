for dir in */; do
  # Strip the trailing slash
  dir=${dir%/}

  # Skip if already listed in .gitmodules
  if [ -f .gitmodules ] && git config -f .gitmodules --get-regexp "^submodule\..*\.path$" | awk '{print $2}' | grep -Fxq "$dir"; then
    echo "Skipping $dir: Already registered in .gitmodules."
    continue
  fi

  # Verify it is a standalone git repo (.git is a directory, not a submodule pointer file)
  if [ -d "$dir/.git" ]; then
    url=$(git -C "$dir" config --get remote.origin.url)

    if [ -n "$url" ]; then
      echo "Registering $dir ($url)..."
      git submodule add "$url" "$dir"
    else
      echo "Skipping $dir: No remote.origin.url found."
    fi
  else
    echo "Skipping $dir: Not a standalone Git repository."
  fi
done
