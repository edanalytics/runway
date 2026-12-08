import { Box, Flex, HStack, Link, VStack } from '@chakra-ui/react';
import { Outlet, useRouterState } from '@tanstack/react-router';
import { AppBar } from './AppBar';
import { Nav } from './Nav';
import { Metas } from './Metas';
import { Footer } from './Footer';
import backgroundUrl from '../../assets/background-logo.svg';

export const StandardLayout = () => {
  const matches = useRouterState({ select: (s) => s.matches });
  const hideSideNav = matches[matches.length - 1].context.hideSideNav;

  return (
    <VStack spacing={0} minH="100vh" height="100%" bg="blue.700" color="blue.50">
      <Metas />
      <Link
        href="#main-content"
        // Focus the target without changing the URL, so the router doesn't treat it as a navigation.
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('main-content')?.focus();
        }}
        position="absolute"
        top="0"
        left="0"
        zIndex={3}
        layerStyle="buttonPrimary"
        padding="200"
        transform="translateY(-100%)"
        _focus={{ transform: 'none', top: '200', left: '200' }} // inset so the whole ring is on screen
      >
        Skip to main content
      </Link>
      <AppBar />
      <Flex flexGrow="1" width="100%" flexDirection="column">
        <HStack
          flexGrow="1"
          align="start"
          background={`url("${backgroundUrl}")`} // without double-quotes, vite won't build this properly; this and other style props get dropped
          backgroundRepeat="no-repeat"
          backgroundSize="cover"
          backgroundPosition="top"
          backgroundAttachment="fixed"
          gap="700"
          paddingLeft="400"
          paddingRight="700"
        >
          {!hideSideNav ? (
            <Box position="sticky" top="0" paddingTop="500">
              <Nav />
            </Box>
          ) : null}

          <Box
            as="main"
            id="main-content"
            tabIndex={-1}
            _focus={{ outline: 'none', boxShadow: 'none' }}
            flexGrow={1}
            height="100%"
            paddingTop="500"
          >
            <Outlet />
          </Box>
        </HStack>
        <Footer />
      </Flex>
    </VStack>
  );
};
