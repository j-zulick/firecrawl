package main

/*
#include <stdlib.h>
*/
import "C"
import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync/atomic"
	"time"
	"unsafe"

	md "github.com/firecrawl/html-to-markdown"
	"github.com/firecrawl/html-to-markdown/plugin"
)

// Some small pages keep the HTML parser busy for minutes, because its work
// grows with the square of their size. Parsing stops at the time limit. The
// step after it cannot be stopped, so it runs on after the caller got its
// answer; this many of those may run before new pages are refused.
const maxAbandoned = 8

var abandoned atomic.Int32

var errOverLimit = errors.New("over the time limit")

// limitedReader hands the page to the parser in small pieces and fails once
// the deadline has passed.
type limitedReader struct {
	page     io.Reader
	deadline time.Time
}

func (r limitedReader) Read(p []byte) (int, error) {
	if !time.Now().Before(r.deadline) {
		return 0, errOverLimit
	}
	if len(p) > 4096 {
		p = p[:4096]
	}
	return r.page.Read(p)
}

type result struct {
	markdown  string
	overLimit bool
}

func convert(html string, deadline time.Time) (res result) {
	defer func() {
		if r := recover(); r != nil {
			// The same answer as for a page the parser gives up on. The value
			// could quote the page, so only its type is written.
			fmt.Fprintf(os.Stderr, "html-to-markdown: conversion failed (%T)\n", r)
			res = result{}
		}
	}()

	converter := md.NewConverter("", true, nil)
	converter.Use(plugin.GitHubFlavored())
	converter.Use(plugin.RobustCodeBlock())

	markdown, err := converter.ConvertReader(limitedReader{strings.NewReader(html), deadline})
	if errors.Is(err, errOverLimit) {
		return result{overLimit: true}
	}
	// Any other error, such as more than 512 levels, leaves the text empty.
	return result{markdown: markdown.String()}
}

// ConvertHTMLToMarkdown returns NULL when the page takes longer than limitMs,
// or when too many earlier pages over the limit are still running.
//
//export ConvertHTMLToMarkdown
func ConvertHTMLToMarkdown(html *C.char, limitMs C.int) *C.char {
	if abandoned.Load() >= maxAbandoned {
		return nil
	}

	// Copied before the goroutine starts: the caller frees html on return.
	page := C.GoString(html)
	limit := time.Duration(limitMs) * time.Millisecond
	done := make(chan result, 1)
	deadline := time.Now().Add(limit)
	go func() { done <- convert(page, deadline) }()

	timer := time.NewTimer(limit)
	defer timer.Stop()
	select {
	case res := <-done:
		if res.overLimit {
			return nil
		}
		return C.CString(res.markdown)
	case <-timer.C:
		abandoned.Add(1)
		go func() {
			<-done
			abandoned.Add(-1)
		}()
		return nil
	}
}

// AbandonedConversions is the number of pages over the limit still running.
//
//export AbandonedConversions
func AbandonedConversions() C.int {
	return C.int(abandoned.Load())
}

//export FreeCString
func FreeCString(s *C.char) {
	C.free(unsafe.Pointer(s))
}

func main() {
	// This function is required for the main package
}
